import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Award,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Coins,
  Gift,
  Info,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
  Zap,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import {
  CoinTransactionCategory,
  CoinTransactionFilter,
  fetchUserCoinHistory,
  UserCoinHistoryResponse,
} from '../services/api';
import { GoldCoinIcon } from './Icons';

interface CoinHistorySectionProps {
  userToken: string | null;
  refreshSignal?: number;
  fallbackBalance: number;
}

const PAGE_SIZE = 10;

const FILTER_OPTIONS: ReadonlyArray<{ key: CoinTransactionFilter; label: string }> = [
  { key: 'all', label: 'Barchasi' },
  { key: 'income', label: 'Kirimlar' },
  { key: 'expense', label: 'Chiqimlar' },
  { key: 'referral', label: 'Referal' },
  { key: 'task', label: 'Vazifalar' },
  { key: 'other', label: 'Boshqa' },
];

function formatUzDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('uz-UZ', {
    timeZone: 'Asia/Tashkent',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms));
}

function renderCategoryIcon(category: CoinTransactionCategory, txType: 'income' | 'expense') {
  if (txType === 'expense' && category === 'upgrade') {
    return <Zap className="w-4 h-4 text-rose-400" />;
  }
  switch (category) {
    case 'tap':
      return <Coins className="w-4 h-4 text-amber-400" />;
    case 'referral':
      return <Users className="w-4 h-4 text-emerald-400" />;
    case 'task':
      return <CheckCircle2 className="w-4 h-4 text-amber-400" />;
    case 'daily':
      return <Gift className="w-4 h-4 text-amber-300" />;
    case 'achievement':
      return <Award className="w-4 h-4 text-amber-400" />;
    case 'admin_reward':
      return <ShieldCheck className="w-4 h-4 text-emerald-400" />;
    case 'upgrade':
      return <Zap className="w-4 h-4 text-rose-400" />;
    case 'adjustment':
    default:
      return txType === 'expense' ? (
        <ArrowUpRight className="w-4 h-4 text-rose-400" />
      ) : (
        <Sparkles className="w-4 h-4 text-amber-300" />
      );
  }
}

export const CoinHistorySection: React.FC<CoinHistorySectionProps> = ({
  userToken,
  refreshSignal = 0,
  fallbackBalance,
}) => {
  const [filter, setFilter] = useState<CoinTransactionFilter>('all');
  const [page, setPage] = useState(1);
  const [history, setHistory] = useState<UserCoinHistoryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadHistory = useCallback(async () => {
    if (!userToken) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++fetchSeqRef.current;

    setLoading(true);
    setError(null);
    try {
      const data = await fetchUserCoinHistory(
        userToken,
        {
          filter,
          page,
          limit: PAGE_SIZE,
        },
        { signal: controller.signal },
      );
      if (seq !== fetchSeqRef.current) return;
      setHistory(data);
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        seq !== fetchSeqRef.current
      ) {
        return;
      }
      setError(
        err instanceof Error ? err.message : 'Coin tarixini yuklashda xatolik yuz berdi',
      );
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [filter, page, userToken]);

  useEffect(() => {
    void loadHistory();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadHistory, refreshSignal]);

  const handleFilterChange = (nextFilter: CoinTransactionFilter) => {
    if (nextFilter === filter) return;
    setFilter(nextFilter);
    setPage(1);
  };

  const summary = history?.summary;
  const counts = history?.counts;
  const items = history?.items ?? [];
  const pagination = history?.pagination ?? {
    page: 1,
    limit: PAGE_SIZE,
    total: 0,
    totalPages: 1,
  };

  return (
    <div className="space-y-3.5">
      {/* Header + Manual Refresh */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-stone-300">
          Balans harakatlari xulosasi
        </span>
        <button
          type="button"
          disabled={loading || !userToken}
          onClick={() => void loadHistory()}
          className="inline-flex items-center gap-1 text-xs text-amber-400 hover:text-amber-300 font-semibold cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          {loading ? 'Yangilanmoqda...' : 'Yangilash'}
        </button>
      </div>

      {/* Summary 2x2 Grid */}
      <div className="grid grid-cols-2 gap-2.5">
        <div className="tapuz-card-left rounded-[16px] p-3">
          <div className="text-[11px] text-amber-200/80">Joriy balans</div>
          <div className="flex items-center gap-1.5 mt-0.5">
            <GoldCoinIcon size={18} />
            <span className="font-display text-lg font-extrabold text-white tabular-nums">
              {formatUzNumber(summary?.currentBalance ?? fallbackBalance)}
            </span>
          </div>
          <div className="text-[10.5px] text-stone-400 mt-0.5">Mavjud TapCoin</div>
        </div>

        <div className="tapuz-card-subtle rounded-[16px] p-3">
          <div className="text-[11px] text-stone-400">Tranzaksiyalar</div>
          <div className="font-display text-lg font-bold text-white tabular-nums mt-0.5">
            {formatUzNumber(summary?.transactionCount ?? 0)} ta
          </div>
          <div className="text-[10.5px] text-stone-500 mt-0.5">Jami qayd etilgan</div>
        </div>

        <div className="tapuz-card-subtle rounded-[16px] p-3">
          <div className="text-[11px] text-stone-400">Jami kirim</div>
          <div className="font-display text-base font-bold text-emerald-400 tabular-nums mt-0.5">
            +{formatUzNumber(summary?.totalReceived ?? 0)}
          </div>
          <div className="text-[10.5px] text-stone-500 mt-0.5">Olingan TapCoin</div>
        </div>

        <div className="tapuz-card-subtle rounded-[16px] p-3">
          <div className="text-[11px] text-stone-400">Jami chiqim</div>
          <div className="font-display text-base font-bold text-rose-400 tabular-nums mt-0.5">
            -{formatUzNumber(summary?.totalSpent ?? 0)}
          </div>
          <div className="text-[10.5px] text-stone-500 mt-0.5">Sarflangan TapCoin</div>
        </div>
      </div>

      {/* Honest Historical Note Banner (only shown if pre-ledger history or reset applies) */}
      {summary?.historicalNote && (
        <div className="rounded-2xl px-3.5 py-2.5 bg-[#150E08] border border-amber-500/25 flex items-start gap-2 text-[11px] text-stone-300 leading-snug">
          <Info className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p>{summary.historicalNote}</p>
            {summary.untrackedDelta !== 0 && (
              <p className="text-amber-300/90 tabular-nums font-medium">
                Jurnalga kirmagan oldingi farq:{' '}
                {summary.untrackedDelta > 0 ? '+' : ''}
                {formatUzNumber(summary.untrackedDelta)} TapCoin
              </p>
            )}
          </div>
        </div>
      )}

      {/* Error Banner (preserves previously displayed list if refresh fails) */}
      {error && (
        <div className="rounded-2xl px-3.5 py-2.5 bg-rose-950/40 border border-rose-500/35 text-xs text-rose-200 flex items-center justify-between gap-2">
          <span>{error}</span>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadHistory()}
            className="text-amber-300 font-semibold underline shrink-0 cursor-pointer disabled:opacity-50"
          >
            Qayta
          </button>
        </div>
      )}

      {/* Category & Type Filter Grid */}
      <div className="grid grid-cols-3 gap-1.5 p-1 rounded-2xl bg-[#120C08] border border-amber-500/20">
        {FILTER_OPTIONS.map((opt) => {
          const active = filter === opt.key;
          const count = counts ? counts[opt.key] : null;
          return (
            <button
              key={opt.key}
              type="button"
              onClick={() => handleFilterChange(opt.key)}
              className={`py-2 px-1.5 rounded-xl text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap truncate ${
                active
                  ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                  : 'text-stone-400 hover:text-stone-200'
              }`}
            >
              {opt.label}
              {count !== null ? ` (${count})` : ''}
            </button>
          );
        })}
      </div>

      {/* Transactions List */}
      {loading && !history ? (
        <div className="tapuz-card-subtle rounded-[18px] p-6 text-center text-xs text-stone-400">
          Coin tarixi serverdan yuklanmoqda...
        </div>
      ) : items.length === 0 ? (
        <div className="tapuz-card-subtle rounded-[18px] p-6 text-center space-y-1.5">
          <div className="text-xs font-semibold text-stone-200">
            Ushbu bo&apos;limda tranzaksiyalar topilmadi
          </div>
          <p className="text-[11px] text-stone-400 leading-relaxed">
            Tanga bosganingizda, mukofot olganingizda yoki kuchaytirish xarid qilganingizda barcha harakatlar shu yerda ko&apos;rinadi.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((item) => {
            const isIncome = item.txType === 'income';
            return (
              <div
                key={item.id}
                className="rounded-[16px] px-3.5 py-3 bg-[#120C08] border border-amber-500/15 flex items-start justify-between gap-3"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <div
                    className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5 border ${
                      isIncome
                        ? 'bg-emerald-500/10 border-emerald-500/25'
                        : 'bg-rose-500/10 border-rose-500/25'
                    }`}
                  >
                    {renderCategoryIcon(item.category, item.txType)}
                  </div>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[12.5px] font-semibold text-white leading-snug">
                        {item.description}
                      </span>
                    </div>
                    <div className="text-[11px] text-stone-400 mt-0.5 leading-snug">
                      {item.reason}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] text-stone-500 mt-1 tabular-nums">
                      <span>{formatUzDateTime(item.createdAt)}</span>
                      <span>·</span>
                      <span className="text-stone-400">{item.categoryLabel}</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col items-end shrink-0 text-right">
                  <div
                    className={`inline-flex items-center gap-0.5 text-xs font-bold tabular-nums ${
                      isIncome ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {isIncome ? (
                      <ArrowDownLeft className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <ArrowUpRight className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>
                      {isIncome ? '+' : '-'}
                      {formatUzNumber(item.amount)}
                    </span>
                  </div>

                  {item.balanceAfter !== null ? (
                    <span className="text-[10px] text-stone-400 tabular-nums mt-1">
                      Qoldiq: {formatUzNumber(item.balanceAfter)}
                    </span>
                  ) : (
                    <span className="text-[10px] text-stone-500 mt-1">
                      Tarixiy yozuv
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Server-side Pagination */}
      {pagination.totalPages > 1 && (
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-amber-500/15">
          <button
            type="button"
            disabled={loading || pagination.page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-[#150E09] border border-amber-500/25 text-[11px] font-semibold text-stone-200 hover:border-amber-400/50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
            Oldingi
          </button>
          <span className="text-[11px] text-stone-400 tabular-nums">
            {pagination.page} / {pagination.totalPages} · Jami {formatUzNumber(pagination.total)} ta
          </span>
          <button
            type="button"
            disabled={loading || pagination.page >= pagination.totalPages}
            onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-[#150E09] border border-amber-500/25 text-[11px] font-semibold text-stone-200 hover:border-amber-400/50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Keyingi
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};
