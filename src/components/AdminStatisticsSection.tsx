import React from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckSquare,
  RefreshCw,
  Share2,
  UserPlus,
  Users,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import type { AdminStatisticsResponse } from '../services/api';

interface AdminStatisticsSectionProps {
  statistics: AdminStatisticsResponse | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}

interface StatCardConfig {
  key: keyof Pick<
    AdminStatisticsResponse,
    | 'totalRegisteredUsers'
    | 'newUsersToday'
    | 'activeUsersLast7Days'
    | 'totalRealReferrals'
    | 'totalCompletedTasks'
  >;
  label: string;
  sublabel: string;
  icon: React.ComponentType<{ className?: string }>;
  fullWidth?: boolean;
}

const STAT_CARDS: ReadonlyArray<StatCardConfig> = [
  {
    key: 'totalRegisteredUsers',
    label: 'Total registered users',
    sublabel: 'Verified real accounts',
    icon: Users,
  },
  {
    key: 'newUsersToday',
    label: 'New users registered today',
    sublabel: 'Uzbekistan (UTC+5)',
    icon: UserPlus,
  },
  {
    key: 'activeUsersLast7Days',
    label: 'Active users in the last 7 days',
    sublabel: 'Last 7 days activity',
    icon: Activity,
  },
  {
    key: 'totalRealReferrals',
    label: 'Total real referrals',
    sublabel: 'Credited unique referrals',
    icon: Share2,
  },
  {
    key: 'totalCompletedTasks',
    label: 'Total completed tasks',
    sublabel: 'Credited unique task claims',
    icon: CheckSquare,
    fullWidth: true,
  },
];

function formatStatValue(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return formatUzNumber(Math.trunc(value));
}

export const AdminStatisticsSection: React.FC<AdminStatisticsSectionProps> = ({
  statistics,
  loading,
  error,
  onRefresh,
}) => {
  const updatedLabel = statistics?.generatedAt
    ? new Date(statistics.generatedAt).toLocaleTimeString('uz-UZ', {
        hour: '2-digit',
        minute: '2-digit',
      })
    : null;

  return (
    <div className="space-y-3">
      {/* Header row */}
      <div className="rounded-[20px] p-3.5 bg-[#150E09] border border-amber-500/35 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
            <BarChart3 className="w-4 h-4 text-amber-400" />
          </div>
          <div className="min-w-0">
            <h4 className="font-display text-sm font-bold text-white leading-tight">
              Admin Statistics
            </h4>
            <p className="text-[11px] text-stone-400 truncate">
              {updatedLabel
                ? `PostgreSQL · Updated ${updatedLabel} (UTC+5)`
                : 'PostgreSQL · Real user data'}
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={loading}
          onClick={onRefresh}
          className="shrink-0 min-h-[40px] px-3 rounded-xl bg-[#1D140C] border border-amber-500/40 text-amber-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer active:scale-95 transition-transform disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>{loading ? 'Loading...' : 'Refresh'}</span>
        </button>
      </div>

      {/* Error state */}
      {error && (
        <div className="rounded-2xl p-3.5 bg-rose-950/35 border border-rose-500/40 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-rose-200">
                Could not load statistics
              </div>
              <p className="text-[11px] text-rose-300/90 mt-0.5 break-words">{error}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            className="shrink-0 min-h-[36px] px-3 rounded-xl bg-rose-500/20 border border-rose-400/50 text-rose-200 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
          >
            Retry
          </button>
        </div>
      )}

      {/* 5 simple black-and-gold statistic cards */}
      <div className="grid grid-cols-2 gap-2.5">
        {STAT_CARDS.map((card) => {
          const Icon = card.icon;
          const rawValue = statistics ? statistics[card.key] : null;
          const formatted = formatStatValue(rawValue);

          return (
            <div
              key={card.key}
              className={`rounded-[18px] p-3.5 bg-[#120C08] border border-amber-500/30 flex flex-col justify-between gap-2.5 ${
                card.fullWidth ? 'col-span-2' : ''
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11.5px] font-semibold text-stone-200 leading-snug">
                    {card.label}
                  </div>
                  <div className="text-[10px] text-stone-500 mt-0.5">{card.sublabel}</div>
                </div>
                <div className="w-8 h-8 rounded-xl bg-amber-500/12 border border-amber-500/30 flex items-center justify-center shrink-0">
                  <Icon className="w-4 h-4 text-amber-400" />
                </div>
              </div>

              {loading && !statistics ? (
                <div
                  className="h-7 w-24 rounded-lg bg-amber-500/10 animate-pulse"
                  aria-label="Loading statistic"
                />
              ) : formatted !== null ? (
                <div className="font-display text-2xl font-bold text-amber-300 tabular-nums tracking-tight leading-none">
                  {formatted}
                </div>
              ) : (
                <div className="text-xs font-semibold text-stone-400 py-1">
                  Data unavailable
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
