import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  Clock,
  Gift,
  History,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  UserCheck,
  XCircle,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import {
  AdminRewardChannelStatus,
  AdminRewardSearchUser,
  AdminUserRewardEntry,
  AdminUserRewardsListResponse,
  fetchAdminRewardChannelStatus,
  fetchAdminUserRewards,
  issueAdminUserRewardApi,
  IssueAdminRewardResponse,
  retryAdminRewardAnnouncementApi,
  searchAdminUsersForReward,
} from '../services/api';
import { GoldCoinIcon } from './Icons';

interface AdminUserRewardsSectionProps {
  adminToken: string;
  onNotify: (msg: string) => void;
  onRewardIssued: () => void;
}

const AMOUNT_PRESETS = [1000, 5000, 10000, 25000];
const REASON_PRESETS = ["Tanlov g'olibi", 'Faol foydalanuvchi', "Maxsus sovg'a"];

function generateTransactionRef(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `arwtx_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `arwtx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function getPublicPreviewLabel(username: string | null | undefined): string {
  const cleaned = typeof username === 'string' ? username.trim().replace(/^@+/, '') : '';
  if (/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(cleaned)) {
    return `@${cleaned}`;
  }
  return 'TAPUZ ishtirokchisi';
}

export const AdminUserRewardsSection: React.FC<AdminUserRewardsSectionProps> = ({
  adminToken,
  onNotify,
  onRewardIssued,
}) => {
  const [subView, setSubView] = useState<'award' | 'history'>('award');

  // Channel permission status
  const [channelStatus, setChannelStatus] = useState<AdminRewardChannelStatus | null>(null);
  const [checkingChannel, setCheckingChannel] = useState(false);

  // Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<AdminRewardSearchUser[]>([]);
  const [searching, setSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);

  // Selected recipient & reward form
  const [selectedUser, setSelectedUser] = useState<AdminRewardSearchUser | null>(null);
  const [amountInput, setAmountInput] = useState('10000');
  const [reasonInput, setReasonInput] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // Review confirmation modal & idempotency token
  const [reviewOpen, setReviewOpen] = useState(false);
  const [pendingTxRef, setPendingTxRef] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  // Last completed result (separate credit vs announcement status)
  const [lastResult, setLastResult] = useState<IssueAdminRewardResponse | null>(null);

  // History state
  const [historyData, setHistoryData] = useState<AdminUserRewardsListResponse | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const loadChannelStatus = useCallback(async () => {
    setCheckingChannel(true);
    try {
      const status = await fetchAdminRewardChannelStatus(adminToken);
      setChannelStatus(status);
    } catch {
      setChannelStatus(null);
    } finally {
      setCheckingChannel(false);
    }
  }, [adminToken]);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await fetchAdminUserRewards(adminToken);
      setHistoryData(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Mukofotlar tarixini yuklashda xatolik');
    } finally {
      setLoadingHistory(false);
    }
  }, [adminToken, onNotify]);

  const runSearch = useCallback(
    async (query: string) => {
      setSearching(true);
      try {
        const res = await searchAdminUsersForReward(adminToken, query);
        setSearchResults(res.users);
        setHasSearched(true);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Foydalanuvchini qidirishda xatolik');
      } finally {
        setSearching(false);
      }
    },
    [adminToken, onNotify],
  );

  useEffect(() => {
    loadChannelStatus();
    loadHistory();
    runSearch('');
  }, [loadChannelStatus, loadHistory, runSearch]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    runSearch(searchQuery);
  };

  const parsedAmount = Number(amountInput.replace(/[\s,]/g, ''));

  const handleOpenReview = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!selectedUser) {
      setFormError('Avval mukofot oluvchi foydalanuvchini tanlang');
      return;
    }
    if (!Number.isInteger(parsedAmount) || parsedAmount < 1 || parsedAmount > 10_000_000) {
      setFormError("Mukofot miqdori 1 dan 10,000,000 gacha musbat butun son bo'lishi kerak");
      return;
    }
    const cleanReason = reasonInput.trim();
    if (cleanReason.length < 3 || cleanReason.length > 200) {
      setFormError("Mukofot sababi kamida 3 ta belgidan iborat bo'lishi shart");
      return;
    }

    // Generate a fresh unique idempotency key for this specific confirmation
    setPendingTxRef(generateTransactionRef());
    setReviewOpen(true);
  };

  const handleConfirmAward = async () => {
    if (!selectedUser || submitting) return;
    setSubmitting(true);
    setFormError(null);

    try {
      const txRef = pendingTxRef || generateTransactionRef();
      const res = await issueAdminUserRewardApi(adminToken, {
        recipientUserId: selectedUser.id,
        amount: parsedAmount,
        reason: reasonInput.trim(),
        transactionRef: txRef,
      });

      setReviewOpen(false);
      setLastResult(res);

      // Update selected user balance locally so admin sees immediate updated balance
      setSelectedUser((prev) =>
        prev && prev.id === res.recipient.id ? { ...prev, balance: res.recipient.newBalance } : prev,
      );
      setSearchResults((prev) =>
        prev.map((u) => (u.id === res.recipient.id ? { ...u, balance: res.recipient.newBalance } : u)),
      );
      setReasonInput('');
      setPendingTxRef('');

      if (res.reward.announcementStatus === 'sent') {
        onNotify(
          `+${formatUzNumber(res.reward.amount)} TAPUZ qo'shildi va @tapuz_news kanaliga e'lon yuborildi`,
        );
      } else {
        onNotify(
          `+${formatUzNumber(res.reward.amount)} TAPUZ balansga qo'shildi (e'lonni qayta yuborish mumkin)`,
        );
      }

      await loadHistory();
      onRewardIssued();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Mukofot berishda xatolik';
      setFormError(msg);
      setReviewOpen(false);
      onNotify(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryAnnouncement = async (reward: AdminUserRewardEntry) => {
    if (retryingId) return;
    setRetryingId(reward.id);
    try {
      const res = await retryAdminRewardAnnouncementApi(adminToken, reward.id);
      if (lastResult && lastResult.reward.id === res.reward.id) {
        setLastResult({ ...lastResult, reward: res.reward });
      }
      if (res.reward.announcementStatus === 'sent') {
        onNotify(`E'lon ${res.reward.announcementChannel} kanaliga muvaffaqiyatli yuborildi!`);
      } else {
        onNotify(res.reward.announcementError || "E'lonni qayta yuborib bo'lmadi");
      }
      await loadHistory();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "E'lonni qayta yuborishda xatolik");
    } finally {
      setRetryingId(null);
    }
  };

  const formatDate = (iso: string) => {
    try {
      return new Date(iso).toLocaleDateString('uz-UZ', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    } catch {
      return iso;
    }
  };

  const formatDateTime = (iso: string) => {
    try {
      return new Date(iso).toLocaleString('uz-UZ', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return iso;
    }
  };

  const summary = historyData?.summary;
  const rewards = historyData?.rewards ?? [];

  return (
    <div className="space-y-3">
      {/* Section Header & Live @tapuz_news Bot Permission Status */}
      <div className="rounded-[18px] p-3.5 bg-[#0F1420] border border-amber-500/35 space-y-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-2.5 min-w-0">
            <Award className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="text-xs font-bold text-white">
                @tapuz_news kanaliga avtomatik e&apos;lon
              </div>
              <div className="text-[11px] text-stone-300 mt-0.5 leading-snug">
                {!channelStatus ? (
                  'Kanal ruxsati tekshirilmoqda...'
                ) : channelStatus.canPost ? (
                  <span className="text-emerald-400 font-medium">
                    @{channelStatus.botUsername} kanalda administrator — e&apos;lonlar avtomatik
                    yuboriladi
                  </span>
                ) : (
                  <span className="text-amber-300">
                    {channelStatus.error ||
                      `@${channelStatus.botUsername} ni @tapuz_news kanaliga Administrator qilib qo'shing`}
                  </span>
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={checkingChannel}
            onClick={loadChannelStatus}
            aria-label="Kanal ruxsatini qayta tekshirish"
            className="min-h-[38px] min-w-[38px] rounded-xl bg-stone-900/90 border border-stone-700 text-stone-300 hover:text-amber-300 flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingChannel ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Sub-navigation: Award vs History */}
      <div className="grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-[#120D0A] border border-amber-500/20">
        <button
          type="button"
          onClick={() => setSubView('award')}
          className={`min-h-[44px] px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap ${
            subView === 'award'
              ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
              : 'text-stone-400 hover:text-stone-200'
          }`}
        >
          <Gift className="w-3.5 h-3.5 shrink-0" />
          Mukofot berish
        </button>
        <button
          type="button"
          onClick={() => setSubView('history')}
          className={`min-h-[44px] px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap ${
            subView === 'history'
              ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
              : 'text-stone-400 hover:text-stone-200'
          }`}
        >
          <History className="w-3.5 h-3.5 shrink-0" />
          Tarix ({summary?.totalCount ?? rewards.length})
        </button>
      </div>

      {/* AWARD FLOW VIEW */}
      {subView === 'award' && (
        <div className="space-y-3">
          {/* SEPARATE DUAL STATUS CARD AFTER ISSUING A REWARD */}
          {lastResult && (
            <div className="rounded-[18px] p-3.5 bg-[#0D131D] border border-emerald-500/40 space-y-2.5">
              {/* 1. Balance Credit Status */}
              <div className="flex items-start gap-2.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-xs font-bold text-emerald-300">
                    {lastResult.duplicate
                      ? 'Ushbu mukofot allaqachon tasdiqlangan (takroriy hisoblash bloklandi)'
                      : 'Mukofot foydalanuvchi balansiga muvaffaqiyatli qo‘shildi'}
                  </div>
                  <div className="text-[11px] text-stone-200 tabular-nums">
                    {lastResult.reward.recipientPublicLabel} ·{' '}
                    <span className="font-bold text-amber-400">
                      +{formatUzNumber(lastResult.reward.amount)} TAPUZ
                    </span>{' '}
                    · Yangi balans: {formatUzNumber(lastResult.recipient.newBalance)} TAPUZ
                  </div>
                  <div className="text-[10px] text-stone-400 font-mono truncate">
                    Tranzaksiya: {lastResult.reward.transactionRef}
                  </div>
                </div>
              </div>

              {/* 2. Separate Telegram Announcement Status */}
              <div className="border-t border-stone-800/90 pt-2.5 flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  {lastResult.reward.announcementStatus === 'sent' ? (
                    <Send className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div
                      className={`text-xs font-semibold ${
                        lastResult.reward.announcementStatus === 'sent'
                          ? 'text-emerald-300'
                          : 'text-rose-300'
                      }`}
                    >
                      {lastResult.reward.announcementStatus === 'sent'
                        ? `${lastResult.reward.announcementChannel} kanaliga e'lon yuborildi`
                        : `${lastResult.reward.announcementChannel} kanaliga e'lon yuborilmadi`}
                    </div>
                    {lastResult.reward.announcementError && (
                      <div className="text-[11px] text-rose-200/90 mt-0.5 break-words leading-snug">
                        {lastResult.reward.announcementError}
                      </div>
                    )}
                  </div>
                </div>

                {lastResult.reward.announcementStatus !== 'sent' && (
                  <button
                    type="button"
                    disabled={retryingId === lastResult.reward.id}
                    onClick={() => handleRetryAnnouncement(lastResult.reward)}
                    className="shrink-0 min-h-[40px] px-3 rounded-xl bg-amber-500/20 border border-amber-400/50 text-amber-300 text-[11px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${retryingId === lastResult.reward.id ? 'animate-spin' : ''}`}
                    />
                    Qayta yuborish
                  </button>
                )}
              </div>
            </div>
          )}

          {/* STEP 1: USER SEARCH */}
          <div className="rounded-[18px] p-3.5 bg-[#120D0A] border border-stone-800 space-y-2.5">
            <div className="text-xs font-bold text-white">1. Foydalanuvchini qidirish</div>
            <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Telegram ID yoki @username"
                  className="w-full min-h-[44px] pl-9 pr-3 rounded-xl bg-black/75 border border-stone-700 text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>
              <button
                type="submit"
                disabled={searching}
                className="min-h-[44px] px-3.5 rounded-xl bg-amber-500/20 border border-amber-400/50 text-amber-300 text-xs font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {searching ? '...' : 'Qidirish'}
              </button>
            </form>

            {/* Search results list */}
            {searching ? (
              <div className="text-center text-xs text-stone-400 py-4">Qidirilmoqda...</div>
            ) : hasSearched && searchResults.length === 0 ? (
              <div className="rounded-xl p-3 bg-black/40 border border-stone-800 text-center text-xs text-stone-400">
                Mos foydalanuvchi topilmadi. Telegram ID yoki @username ni tekshiring.
              </div>
            ) : (
              <div className="space-y-1.5 max-h-[220px] overflow-y-auto no-scrollbar pr-0.5">
                {searchResults.map((u) => {
                  const isSelected = selectedUser?.id === u.id;
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => {
                        setSelectedUser(u);
                        setFormError(null);
                      }}
                      className={`w-full min-h-[56px] p-3 rounded-xl text-left transition-colors cursor-pointer border flex items-center justify-between gap-2 ${
                        isSelected
                          ? 'bg-[#1D150C] border-amber-400/75'
                          : 'bg-[#0D0A08] border-stone-800/90 hover:border-amber-500/35'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs font-bold text-white truncate">
                            {u.username ? `@${u.username}` : u.firstName}
                          </span>
                          {u.username && (
                            <span className="text-[11px] text-stone-400 truncate">
                              · {u.firstName}
                            </span>
                          )}
                        </div>
                        <div className="text-[10.5px] text-stone-400 mt-0.5 tabular-nums">
                          ID: <span className="font-mono text-stone-300">{u.telegramId ?? "Yo'q"}</span>
                          <span aria-hidden="true"> · </span>
                          <span>{formatDate(u.createdAt)}</span>
                        </div>
                      </div>

                      <div className="text-right shrink-0">
                        <div className="text-xs font-bold text-amber-400 tabular-nums">
                          {formatUzNumber(u.balance)}
                        </div>
                        <div className="text-[10px] text-stone-400">
                          {isSelected ? (
                            <span className="text-emerald-400 font-semibold inline-flex items-center gap-0.5">
                              <UserCheck className="w-3 h-3" /> Tanlandi
                            </span>
                          ) : (
                            'TAPUZ'
                          )}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* STEP 2: AWARD AMOUNT & REQUIRED REASON FORM */}
          {selectedUser && (
            <form
              onSubmit={handleOpenReview}
              className="rounded-[18px] p-4 bg-[#150E09] border border-amber-500/45 space-y-3"
            >
              <div className="flex items-start justify-between gap-2 border-b border-stone-800 pb-2.5">
                <div className="min-w-0">
                  <div className="text-[11px] text-amber-300 font-semibold">
                    2. Tanlangan foydalanuvchi
                  </div>
                  <div className="text-sm font-bold text-white truncate mt-0.5">
                    {selectedUser.username ? `@${selectedUser.username}` : selectedUser.firstName}
                  </div>
                  <div className="text-[11px] text-stone-400 tabular-nums mt-0.5">
                    TG ID: <span className="font-mono">{selectedUser.telegramId ?? "Yo'q"}</span> ·
                    Balans: {formatUzNumber(selectedUser.balance)} TAPUZ
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedUser(null)}
                  className="min-h-[36px] px-2 text-[11px] text-stone-400 hover:text-white cursor-pointer"
                >
                  O&apos;zgartirish
                </button>
              </div>

              {/* Amount Input + Presets */}
              <div className="space-y-1.5">
                <label className="block text-[11px] text-stone-300 font-medium">
                  Mukofot miqdori (TAPUZ) *
                </label>
                <input
                  type="number"
                  required
                  min={1}
                  max={10000000}
                  step={1}
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  placeholder="Masalan: 10000"
                  className="w-full min-h-[44px] px-3 rounded-xl bg-black/75 border border-stone-700 text-sm font-bold text-amber-300 tabular-nums focus:outline-none focus:border-amber-400"
                />
                <div className="grid grid-cols-4 gap-1.5">
                  {AMOUNT_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setAmountInput(String(preset))}
                      className="min-h-[36px] rounded-lg bg-[#1A120C] border border-stone-800 hover:border-amber-500/45 text-[11px] font-semibold text-stone-200 tabular-nums cursor-pointer"
                    >
                      +{formatUzNumber(preset)}
                    </button>
                  ))}
                </div>
              </div>

              {/* Required Reason Input + Presets */}
              <div className="space-y-1.5">
                <label className="block text-[11px] text-stone-300 font-medium">
                  Mukofot sababi (majburiy) *
                </label>
                <input
                  type="text"
                  required
                  minLength={3}
                  maxLength={200}
                  value={reasonInput}
                  onChange={(e) => setReasonInput(e.target.value)}
                  placeholder="Masalan: Tanlov g'olibi"
                  className="w-full min-h-[44px] px-3 rounded-xl bg-black/75 border border-stone-700 text-xs text-white focus:outline-none focus:border-amber-400"
                />
                <div className="flex items-center gap-1.5 flex-wrap">
                  {REASON_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setReasonInput(preset)}
                      className="min-h-[34px] px-2.5 rounded-lg bg-[#1A120C] border border-stone-800 hover:border-amber-500/45 text-[11px] text-stone-300 cursor-pointer"
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              {formError && (
                <div className="rounded-xl px-3 py-2 bg-rose-950/40 border border-rose-500/40 text-[11px] text-rose-200">
                  {formError}
                </div>
              )}

              <button
                type="submit"
                className="w-full min-h-[46px] rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform"
              >
                <ShieldCheck className="w-4 h-4 shrink-0" />
                Ko&apos;rib chiqish va tasdiqlash
              </button>
            </form>
          )}
        </div>
      )}

      {/* REWARD HISTORY VIEW */}
      {subView === 'history' && (
        <div className="space-y-3">
          {/* Summary KPI strip */}
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-2xl p-2.5 bg-[#120D0A] border border-stone-800 text-center">
              <div className="text-[10px] text-stone-400">Mukofotlar</div>
              <div className="font-display text-base font-bold text-white tabular-nums">
                {summary?.totalCount ?? 0}
              </div>
            </div>
            <div className="rounded-2xl p-2.5 bg-[#120D0A] border border-stone-800 text-center">
              <div className="text-[10px] text-emerald-300">Yuborildi</div>
              <div className="font-display text-base font-bold text-emerald-400 tabular-nums">
                {summary?.sentCount ?? 0}
              </div>
            </div>
            <div className="rounded-2xl p-2.5 bg-[#120D0A] border border-amber-500/30 text-center">
              <div className="text-[10px] text-amber-300">Jami TAPUZ</div>
              <div className="font-display text-sm font-bold text-amber-400 tabular-nums truncate">
                {formatUzNumber(summary?.totalAmount ?? 0)}
              </div>
            </div>
          </div>

          {loadingHistory && rewards.length === 0 ? (
            <div className="text-center text-xs text-stone-400 py-6">Yuklanmoqda...</div>
          ) : rewards.length === 0 ? (
            <div className="rounded-2xl p-5 bg-[#120C08] border border-stone-800/80 text-center space-y-1.5">
              <Award className="w-6 h-6 text-amber-400 mx-auto" />
              <div className="text-xs font-semibold text-white">Hali mukofotlar berilmagan</div>
              <p className="text-[11px] text-stone-400">
                Foydalanuvchini tanlab birinchi mukofotni yuboring — barcha tarix shu yerda saqlanadi.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {rewards.map((item) => (
                <div
                  key={item.id}
                  className="rounded-[16px] p-3.5 bg-[#120C08] border border-stone-800/90 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-white truncate">
                        {item.recipientUsername
                          ? `@${item.recipientUsername}`
                          : item.recipientPublicLabel}
                      </div>
                      <div className="text-[11.5px] text-stone-200 mt-0.5 leading-snug">
                        {item.reason}
                      </div>
                      <div className="text-[10.5px] text-stone-400 mt-1 tabular-nums flex items-center gap-1.5 flex-wrap">
                        <span>{formatDateTime(item.createdAt)}</span>
                        <span aria-hidden="true">·</span>
                        <span
                          className={`inline-flex items-center gap-1 font-semibold ${
                            item.announcementStatus === 'sent'
                              ? 'text-emerald-400'
                              : item.announcementStatus === 'failed'
                                ? 'text-rose-400'
                                : 'text-amber-300'
                          }`}
                        >
                          {item.announcementStatus === 'sent' ? (
                            <>
                              <CheckCircle2 className="w-3 h-3" />
                              Yuborildi ({item.announcementChannel})
                            </>
                          ) : item.announcementStatus === 'failed' ? (
                            <>
                              <XCircle className="w-3 h-3" />
                              Xatolik
                            </>
                          ) : (
                            <>
                              <Clock className="w-3 h-3" />
                              Kutilmoqda
                            </>
                          )}
                        </span>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div className="flex items-center justify-end gap-1 text-xs font-bold text-amber-400 tabular-nums">
                        <GoldCoinIcon size={14} />+{formatUzNumber(item.amount)}
                      </div>
                      <div className="text-[10px] text-stone-500">TAPUZ</div>
                    </div>
                  </div>

                  {item.announcementError && item.announcementStatus !== 'sent' && (
                    <div className="text-[10.5px] text-rose-300/90 bg-rose-950/30 border border-rose-500/25 rounded-xl px-2.5 py-1.5 break-words">
                      {item.announcementError}
                    </div>
                  )}

                  {item.announcementStatus !== 'sent' && (
                    <button
                      type="button"
                      disabled={retryingId === item.id}
                      onClick={() => handleRetryAnnouncement(item)}
                      className="w-full min-h-[42px] rounded-xl bg-amber-500/15 border border-amber-400/45 text-amber-300 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${retryingId === item.id ? 'animate-spin' : ''}`}
                      />
                      {retryingId === item.id
                        ? 'Yuborilmoqda...'
                        : "E'lonni qayta yuborish (balans o'zgarmaydi)"}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* PRE-CONFIRMATION REVIEW MODAL */}
      {reviewOpen && selectedUser && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          onClick={() => !submitting && setReviewOpen(false)}
        >
          <div
            className="w-full max-w-[390px] rounded-[24px] bg-[#0D111A] border border-amber-500/55 p-5 space-y-4 shadow-[0_0_40px_rgba(245,158,11,0.22)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 text-amber-400">
              <Award className="w-5 h-5 shrink-0" />
              <h4 className="font-display text-base font-bold text-white">
                Mukofotni tasdiqlash
              </h4>
            </div>

            <div className="rounded-2xl p-3.5 bg-black/50 border border-stone-800 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-stone-400">Foydalanuvchi:</span>
                <span className="font-bold text-white truncate">
                  {selectedUser.username ? `@${selectedUser.username}` : selectedUser.firstName}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 tabular-nums">
                <span className="text-stone-400">Telegram ID (faqat admin):</span>
                <span className="font-mono text-stone-300">
                  {selectedUser.telegramId ?? "Yo'q"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 tabular-nums">
                <span className="text-stone-400">Qo&apos;shiladigan mukofot:</span>
                <span className="font-bold text-amber-400">
                  +{formatUzNumber(parsedAmount)} TAPUZ
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 tabular-nums">
                <span className="text-stone-400">Yangi balans:</span>
                <span className="font-semibold text-emerald-400">
                  {formatUzNumber(selectedUser.balance + parsedAmount)} TAPUZ
                </span>
              </div>
              <div className="border-t border-stone-800 pt-2">
                <span className="text-stone-400">Sabab: </span>
                <span className="text-white font-medium">{reasonInput.trim()}</span>
              </div>
            </div>

            {/* Public @tapuz_news Privacy Preview */}
            <div className="rounded-2xl p-3 bg-[#090D14] border border-stone-800/90 space-y-1">
              <div className="text-[10.5px] font-semibold text-amber-300">
                @tapuz_news kanaliga yuboriladigan ochiq matn (shaxsiy ma&apos;lumotsiz):
              </div>
              <div className="text-[11px] text-stone-300 whitespace-pre-line leading-relaxed">
                {`🏆 TAPUZ MUKOFOT!\n\n🎉 Foydalanuvchimiz maxsus mukofot bilan taqdirlandi!\n\n👤 Foydalanuvchi: ${getPublicPreviewLabel(selectedUser.username)}\n🪙 Mukofot: ${formatUzNumber(parsedAmount)} TAPUZ\n🎁 Sabab: ${reasonInput.trim()}\n\nTabriklaymiz! 🔥`}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={submitting}
                onClick={() => setReviewOpen(false)}
                className="min-h-[44px] rounded-xl bg-stone-800 text-stone-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                Bekor qilish
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={handleConfirmAward}
                className="min-h-[44px] rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black text-xs font-bold cursor-pointer disabled:opacity-55"
              >
                {submitting ? 'Yuborilmoqda...' : 'Mukofot berish'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
