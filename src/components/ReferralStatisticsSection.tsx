import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDownUp,
  Award,
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Clock,
  RefreshCw,
  UserCheck,
  Users,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import {
  fetchUserReferralStatistics,
  ReferralPaginationMeta,
  UserReferralStatisticsResponse,
} from '../services/api';
import { GoldCoinIcon } from './Icons';

interface ReferralStatisticsSectionProps {
  userToken: string | null;
  refreshSignal?: number;
}

type HistorySubTab = 'friends' | 'rewards' | 'invitations';

const PAGE_SIZE = 6;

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

function formatUzDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('uz-UZ', {
    timeZone: 'Asia/Tashkent',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function renderRewardBadge(status: 'pending' | 'completed' | 'rejected') {
  if (status === 'completed') {
    return (
      <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 whitespace-nowrap">
        Yakunlangan
      </span>
    );
  }
  if (status === 'pending') {
    return (
      <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-300 border border-amber-500/35 whitespace-nowrap">
        Kutilmoqda
      </span>
    );
  }
  return (
    <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-rose-500/15 text-rose-300 border border-rose-500/35 whitespace-nowrap">
      Rad etilgan
    </span>
  );
}

function renderReferralBadge(status: 'qualified' | 'pending' | 'rejected') {
  if (status === 'qualified') {
    return (
      <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 whitespace-nowrap">
        Tasdiqlangan
      </span>
    );
  }
  if (status === 'pending') {
    return (
      <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-300 border border-amber-500/35 whitespace-nowrap">
        Kutilmoqda
      </span>
    );
  }
  return (
    <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-rose-500/15 text-rose-300 border border-rose-500/35 whitespace-nowrap">
      Rad etilgan
    </span>
  );
}

const PaginationBar: React.FC<{
  meta: ReferralPaginationMeta;
  loading: boolean;
  onPageChange: (nextPage: number) => void;
}> = ({ meta, loading, onPageChange }) => {
  if (meta.totalPages <= 1) return null;
  return (
    <div className="flex items-center justify-between gap-2 pt-2 border-t border-amber-500/15">
      <button
        type="button"
        disabled={loading || meta.page <= 1}
        onClick={() => onPageChange(meta.page - 1)}
        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-[#150E09] border border-amber-500/25 text-[11px] font-semibold text-stone-200 hover:border-amber-400/50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
      >
        <ChevronLeft className="w-3.5 h-3.5" />
        Oldingi
      </button>
      <span className="text-[11px] text-stone-400 tabular-nums">
        {meta.page} / {meta.totalPages} · Jami {formatUzNumber(meta.total)} ta
      </span>
      <button
        type="button"
        disabled={loading || meta.page >= meta.totalPages}
        onClick={() => onPageChange(meta.page + 1)}
        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-[#150E09] border border-amber-500/25 text-[11px] font-semibold text-stone-200 hover:border-amber-400/50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
      >
        Keyingi
        <ChevronRight className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};

export const ReferralStatisticsSection: React.FC<ReferralStatisticsSectionProps> = ({
  userToken,
  refreshSignal = 0,
}) => {
  const [subTab, setSubTab] = useState<HistorySubTab>('friends');
  const [friendsPage, setFriendsPage] = useState(1);
  const [rewardsPage, setRewardsPage] = useState(1);
  const [invitationsPage, setInvitationsPage] = useState(1);
  const [invitationsOrder, setInvitationsOrder] = useState<'asc' | 'desc'>('asc');

  const [stats, setStats] = useState<UserReferralStatisticsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadStats = useCallback(async () => {
    if (!userToken) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++fetchSeqRef.current;

    setLoading(true);
    setError(null);
    try {
      const data = await fetchUserReferralStatistics(
        userToken,
        {
          friendsPage,
          friendsLimit: PAGE_SIZE,
          rewardsPage,
          rewardsLimit: PAGE_SIZE,
          invitationsPage,
          invitationsLimit: PAGE_SIZE,
          invitationsOrder,
        },
        { signal: controller.signal },
      );
      if (seq !== fetchSeqRef.current) return;
      setStats(data);
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        seq !== fetchSeqRef.current
      ) {
        return;
      }
      setError(
        err instanceof Error ? err.message : 'Referal statistikasini yuklashda xatolik',
      );
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [friendsPage, invitationsOrder, invitationsPage, rewardsPage, userToken]);

  useEffect(() => {
    void loadStats();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadStats, refreshSignal]);

  const overview = stats?.overview;
  const whoInvitedMe = stats?.whoInvitedMe ?? null;

  return (
    <section className="space-y-3.5 pt-1" aria-label="Referal statistikasi">
      {/* Section Header + Manual Refresh */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BarChart3 className="w-4 h-4 text-amber-400" />
          <h3 className="font-display text-base font-bold text-white tracking-tight">
            Referal statistikasi
          </h3>
        </div>
        <button
          type="button"
          disabled={loading || !userToken}
          onClick={() => void loadStats()}
          className="inline-flex items-center gap-1 text-xs text-amber-400 hover:text-amber-300 font-semibold cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          {loading ? 'Yangilanmoqda...' : 'Yangilash'}
        </button>
      </div>

      {error && (
        <div className="rounded-2xl px-3.5 py-2.5 bg-rose-950/40 border border-rose-500/35 text-xs text-rose-200 flex items-center justify-between gap-2">
          <span>{error}</span>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadStats()}
            className="text-amber-300 font-semibold underline shrink-0 cursor-pointer disabled:opacity-50"
          >
            Qayta
          </button>
        </div>
      )}

      {loading && !stats ? (
        <div className="tapuz-card-subtle rounded-[18px] p-5 text-center text-xs text-stone-400">
          Referal statistikasi va tarixi serverdan yuklanmoqda...
        </div>
      ) : (
        <>
          {/* 1. REFERRAL OVERVIEW */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="tapuz-card-subtle rounded-[16px] p-3">
              <div className="text-[11px] text-stone-400">Jami takliflar</div>
              <div className="font-display text-xl font-bold text-white tabular-nums mt-0.5">
                {formatUzNumber(overview?.totalInvited ?? 0)}
              </div>
              <div className="text-[10.5px] text-stone-500 mt-0.5">
                Ro&apos;yxatga olingan takliflar
              </div>
            </div>

            <div className="tapuz-card-subtle rounded-[16px] p-3">
              <div className="text-[11px] text-stone-400">Ro&apos;yxatdan o&apos;tgan</div>
              <div className="font-display text-xl font-bold text-white tabular-nums mt-0.5">
                {formatUzNumber(overview?.registeredReferrals ?? 0)}
              </div>
              <div className="text-[10.5px] text-stone-500 mt-0.5">
                Faol hisobga o&apos;tganlar
              </div>
            </div>

            <div className="tapuz-card-subtle rounded-[16px] p-3">
              <div className="text-[11px] text-stone-400">Mukofotga loyiq</div>
              <div className="font-display text-xl font-bold text-emerald-400 tabular-nums mt-0.5">
                {formatUzNumber(overview?.qualifiedReferrals ?? 0)}
              </div>
              <div className="text-[10.5px] text-stone-500 mt-0.5">
                Tasdiqlangan Telegram
              </div>
            </div>

            <div className="tapuz-card-left rounded-[16px] p-3">
              <div className="text-[11px] text-amber-200/80">Jami referal mukofoti</div>
              <div className="flex items-center gap-1.5 mt-0.5">
                <GoldCoinIcon size={16} />
                <span className="font-display text-lg font-bold text-amber-300 tabular-nums">
                  {formatUzNumber(overview?.totalRewardsEarned ?? 0)}
                </span>
              </div>
              <div className="text-[10.5px] text-stone-400 mt-0.5 tabular-nums">
                Kutilayotgan: {formatUzNumber(overview?.pendingRewardsAmount ?? 0)} (
                {overview?.pendingRewardsCount ?? 0} ta)
              </div>
            </div>
          </div>

          {overview?.trackingNote && (
            <p className="text-[10.5px] text-stone-500 leading-snug px-0.5">
              {overview.trackingNote}
            </p>
          )}

          {/* 2. WHO INVITED ME? */}
          <div className="tapuz-card-wide rounded-[18px] p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <UserCheck className="w-4 h-4 text-amber-400" />
                <span className="text-xs font-semibold text-white">Meni kim taklif qilgan?</span>
              </div>
              {whoInvitedMe && renderRewardBadge(whoInvitedMe.referralStatus)}
            </div>

            {whoInvitedMe ? (
              <div className="space-y-1.5 pt-1 border-t border-amber-500/15 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-stone-400">Taklif qiluvchi:</span>
                  <span className="font-semibold text-white truncate">
                    {whoInvitedMe.displayName}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-stone-400">Qo&apos;shilgan sana:</span>
                  <span className="text-stone-200 tabular-nums">
                    {formatUzDate(whoInvitedMe.joinedAt)}
                  </span>
                </div>
                {whoInvitedMe.invitedAt && (
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-stone-400">Taklif sanasi:</span>
                    <span className="text-stone-300 tabular-nums">
                      {formatUzDateTime(whoInvitedMe.invitedAt)}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-xs text-stone-400 pt-0.5">
                Sizni hech kim taklif qilmagan.
              </div>
            )}
          </div>

          {/* 3 / 4 / 5. PAGINATED FRIENDS, REWARD HISTORY, & INVITATION HISTORY */}
          <div className="tapuz-card-subtle rounded-[20px] p-3.5 space-y-3">
            {/* Sub-tabs */}
            <div className="grid grid-cols-3 gap-1 p-1 rounded-2xl bg-[#120C08] border border-amber-500/20">
              <button
                type="button"
                onClick={() => setSubTab('friends')}
                className={`py-2 px-1.5 text-[11px] font-semibold rounded-xl transition-colors cursor-pointer whitespace-nowrap flex items-center justify-center gap-1 ${
                  subTab === 'friends'
                    ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                    : 'text-stone-400 hover:text-stone-200'
                }`}
              >
                <Users className="w-3.5 h-3.5 shrink-0" />
                Do&apos;stlar ({stats?.invitedFriends.pagination.total ?? 0})
              </button>
              <button
                type="button"
                onClick={() => setSubTab('rewards')}
                className={`py-2 px-1.5 text-[11px] font-semibold rounded-xl transition-colors cursor-pointer whitespace-nowrap flex items-center justify-center gap-1 ${
                  subTab === 'rewards'
                    ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                    : 'text-stone-400 hover:text-stone-200'
                }`}
              >
                <Award className="w-3.5 h-3.5 shrink-0" />
                Mukofotlar ({stats?.rewardHistory.pagination.total ?? 0})
              </button>
              <button
                type="button"
                onClick={() => setSubTab('invitations')}
                className={`py-2 px-1.5 text-[11px] font-semibold rounded-xl transition-colors cursor-pointer whitespace-nowrap flex items-center justify-center gap-1 ${
                  subTab === 'invitations'
                    ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                    : 'text-stone-400 hover:text-stone-200'
                }`}
              >
                <Clock className="w-3.5 h-3.5 shrink-0" />
                Tarix ({stats?.invitationHistory.pagination.total ?? 0})
              </button>
            </div>

            {/* SUB-TAB 1: MY INVITED FRIENDS */}
            {subTab === 'friends' && (
              <div className="space-y-2.5">
                {!stats || stats.invitedFriends.items.length === 0 ? (
                  <div className="py-5 text-center text-xs text-stone-400">
                    Hozircha taklif qilingan do&apos;stlar mavjud emas.
                  </div>
                ) : (
                  <>
                    <div className="space-y-2">
                      {stats.invitedFriends.items.map((friend) => (
                        <div
                          key={friend.id}
                          className="rounded-[14px] px-3 py-2.5 bg-[#0D0805] border border-amber-500/15 flex items-center justify-between gap-2.5"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-9 h-9 rounded-full bg-stone-900 border border-amber-500/35 flex items-center justify-center text-amber-400 font-bold text-xs shrink-0">
                              {friend.displayName.slice(0, 1).toUpperCase()}
                            </div>
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-white truncate">
                                {friend.displayName}
                                {friend.isPremium && (
                                  <span className="ml-1 text-[10px] text-amber-400 font-semibold">
                                    · Premium
                                  </span>
                                )}
                              </div>
                              <div className="text-[10.5px] text-stone-400 tabular-nums mt-0.5">
                                Ro&apos;yxatdan o&apos;tgan: {formatUzDateTime(friend.registeredAt)}
                              </div>
                            </div>
                          </div>

                          <div className="flex flex-col items-end gap-1 shrink-0">
                            {renderReferralBadge(friend.referralStatus)}
                            <span className="text-[10px] text-stone-400">
                              Mukofot:{' '}
                              <strong
                                className={
                                  friend.rewardStatus === 'completed'
                                    ? 'text-emerald-400'
                                    : friend.rewardStatus === 'pending'
                                      ? 'text-amber-300'
                                      : 'text-rose-300'
                                }
                              >
                                {friend.rewardStatus === 'completed'
                                  ? 'Berildi'
                                  : friend.rewardStatus === 'pending'
                                    ? 'Kutilmoqda'
                                    : 'Rad etilgan'}
                              </strong>
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>

                    <PaginationBar
                      meta={stats.invitedFriends.pagination}
                      loading={loading}
                      onPageChange={setFriendsPage}
                    />
                  </>
                )}
              </div>
            )}

            {/* SUB-TAB 2: REFERRAL REWARD HISTORY */}
            {subTab === 'rewards' && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between px-1 text-xs">
                  <span className="text-stone-400">Jami ishlangan referal mukofoti:</span>
                  <span className="inline-flex items-center gap-1 font-bold text-amber-300 tabular-nums">
                    <GoldCoinIcon size={14} />
                    {formatUzNumber(stats?.rewardHistory.totalEarned ?? 0)} TapCoin
                  </span>
                </div>

                {!stats || stats.rewardHistory.items.length === 0 ? (
                  <div className="py-5 text-center text-xs text-stone-400">
                    Hozircha referal mukofotlari tarixi bo&apos;sh.
                  </div>
                ) : (
                  <>
                    <div className="space-y-2">
                      {stats.rewardHistory.items.map((item) => (
                        <div
                          key={item.id}
                          className="rounded-[14px] px-3 py-2.5 bg-[#0D0805] border border-amber-500/15 flex items-center justify-between gap-2.5"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-white truncate">
                              {item.friendDisplayName}
                            </div>
                            <div className="text-[10.5px] text-stone-400 tabular-nums mt-0.5">
                              {formatUzDateTime(item.rewardDate)}
                            </div>
                          </div>

                          <div className="flex flex-col items-end gap-1 shrink-0">
                            <span
                              className={`text-xs font-bold tabular-nums ${
                                item.status === 'rejected'
                                  ? 'text-stone-500 line-through'
                                  : 'text-amber-300'
                              }`}
                            >
                              +{formatUzNumber(item.amount)} TapCoin
                            </span>
                            {renderRewardBadge(item.status)}
                          </div>
                        </div>
                      ))}
                    </div>

                    <PaginationBar
                      meta={stats.rewardHistory.pagination}
                      loading={loading}
                      onPageChange={setRewardsPage}
                    />
                  </>
                )}
              </div>
            )}

            {/* SUB-TAB 3: CHRONOLOGICAL REFERRAL INVITATION HISTORY */}
            {subTab === 'invitations' && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 px-1">
                  <span className="text-[11px] text-stone-400">
                    Xronologik tartib ({invitationsOrder === 'asc' ? 'Eskidan yangiga' : 'Yangidan eskiga'})
                  </span>
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => {
                      setInvitationsPage(1);
                      setInvitationsOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-400 hover:text-amber-300 cursor-pointer disabled:opacity-50"
                  >
                    <ArrowDownUp className="w-3 h-3" />
                    Tartib
                  </button>
                </div>

                {!stats || stats.invitationHistory.items.length === 0 ? (
                  <div className="py-5 text-center text-xs text-stone-400">
                    Hozircha takliflar tarixi bo&apos;sh.
                  </div>
                ) : (
                  <>
                    <div className="space-y-2">
                      {stats.invitationHistory.items.map((item) => (
                        <div
                          key={item.id}
                          className="rounded-[14px] px-3 py-2.5 bg-[#0D0805] border border-amber-500/15 flex items-center justify-between gap-2.5"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-white truncate">
                              {item.displayName}
                            </div>
                            <div className="text-[10.5px] text-stone-400 tabular-nums mt-0.5">
                              Ro&apos;yxatdan o&apos;tgan: {formatUzDateTime(item.registeredAt)}
                            </div>
                          </div>

                          <div className="flex flex-col items-end gap-1 shrink-0">
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-md border whitespace-nowrap ${
                                item.qualificationStatus === 'qualified'
                                  ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                  : item.qualificationStatus === 'pending'
                                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                                    : 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                              }`}
                            >
                              {item.qualificationStatus === 'qualified'
                                ? 'Loyiq'
                                : item.qualificationStatus === 'pending'
                                  ? 'Kutilmoqda'
                                  : 'Loyiq emas'}
                            </span>
                            <span className="text-[10px] text-stone-400 tabular-nums">
                              {item.rewardIssued
                                ? `Mukofot berildi (+${formatUzNumber(item.rewardAmount)})`
                                : 'Mukofot berilmagan'}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>

                    <PaginationBar
                      meta={stats.invitationHistory.pagination}
                      loading={loading}
                      onPageChange={setInvitationsPage}
                    />
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
};
