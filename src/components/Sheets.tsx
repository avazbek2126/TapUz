import React, { useEffect, useState } from 'react';
import {
  BatteryCharging,
  CalendarClock,
  Check,
  ChevronRight,
  Flame,
  Gift,
  RefreshCw,
  Send,
  Settings,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Trophy,
  Volume2,
  X,
  Zap,
} from 'lucide-react';
import {
  DAILY_REWARDS,
  formatMultiplier,
  formatUzNumber,
  getDayDiff,
  getEffectiveDailyReward,
  getLocalDateKey,
  getStreakMultiplier,
} from '../data/gameData';
import {
  openTelegramChannelLink,
  RealLeaderboardResponse,
  UserSponsorChannel,
} from '../services/api';
import { AppSettings, GameState, SheetId } from '../types';
import { CoinHistorySection } from './CoinHistorySection';
import { GlowingBoltIcon, GoldCoinIcon } from './Icons';

function getTimeUntilMidnight(): string {
  const now = new Date();
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  const diffSec = Math.max(0, Math.floor((midnight.getTime() - now.getTime()) / 1000));
  const h = String(Math.floor(diffSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((diffSec % 3600) / 60)).padStart(2, '0');
  const s = String(diffSec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

interface SheetsProps {
  activeSheet: SheetId;
  userToken: string | null;
  balanceRefreshSignal?: number;
  state: GameState;
  sponsorChannels: UserSponsorChannel[];
  sponsorsLoading: boolean;
  verifyingSponsorId: string | null;
  leaderboardData: RealLeaderboardResponse | null;
  leaderboardLoading: boolean;
  leaderboardError: string | null;
  leaderboardMode: 'monthly' | 'all';
  isTelegramAdmin: boolean;
  onClose: () => void;
  onOpenAdmin: () => void;
  onChangeLeaderboardMode: (mode: 'monthly' | 'all') => void;
  onRefreshLeaderboard: () => void;
  onClaimDaily: () => void;
  onVerifySponsor: (channel: UserSponsorChannel) => Promise<void>;
  onUseFreeRefill: () => void;
  onUpgradeTapPower: (cost: number) => void;
  onUpgradeEnergyLimit: (cost: number) => void;
  onUpgradeRechargeSpeed: (cost: number) => void;
  onToggleSetting: (key: keyof AppSettings) => void;
}

export const Sheets: React.FC<SheetsProps> = ({
  activeSheet,
  userToken,
  balanceRefreshSignal = 0,
  state,
  sponsorChannels,
  sponsorsLoading,
  verifyingSponsorId,
  leaderboardData,
  leaderboardLoading,
  leaderboardError,
  leaderboardMode,
  isTelegramAdmin,
  onClose,
  onOpenAdmin,
  onChangeLeaderboardMode,
  onRefreshLeaderboard,
  onClaimDaily,
  onVerifySponsor,
  onUseFreeRefill,
  onUpgradeTapPower,
  onUpgradeEnergyLimit,
  onUpgradeRechargeSpeed,
  onToggleSetting,
}) => {
  const [countdown, setCountdown] = useState<string>(getTimeUntilMidnight);

  useEffect(() => {
    if (activeSheet !== 'daily') return;
    setCountdown(getTimeUntilMidnight());
    const id = window.setInterval(() => {
      setCountdown(getTimeUntilMidnight());
    }, 1000);
    return () => window.clearInterval(id);
  }, [activeSheet]);

  if (!activeSheet || activeSheet === 'admin') return null;

  const tapPowerCost = 1000 * state.tapPowerLevel * state.tapPowerLevel;
  const energyLimitCost = 1000 * state.energyLimitLevel * state.energyLimitLevel;
  const rechargeCost = 1500 * state.rechargeSpeedLevel * state.rechargeSpeedLevel;

  // Consecutive daily login & cumulative multiplier calculation
  const todayKey = getLocalDateKey();
  const dayGap = state.lastDailyClaimDate ? getDayDiff(state.lastDailyClaimDate, todayKey) : null;
  const claimedToday = dayGap === 0;
  const streakBroken = dayGap !== null && dayGap > 1 && state.dailyStreak > 0;
  const effectiveStreak = streakBroken ? 0 : state.dailyStreak;

  // Determine which 7-day cycle window to show
  const nextClaimConsecutiveDay = claimedToday ? effectiveStreak + 1 : effectiveStreak + 1;
  const currentCycleIndex = claimedToday
    ? Math.floor(Math.max(0, effectiveStreak - 1) / 7)
    : Math.floor((nextClaimConsecutiveDay - 1) / 7);
  const cycleStartDay = currentCycleIndex * 7 + 1;

  const activeMultiplier = getStreakMultiplier(claimedToday ? effectiveStreak : nextClaimConsecutiveDay);
  const nextDayMultiplier = getStreakMultiplier(effectiveStreak + 1);
  const todayCycleSlot = ((nextClaimConsecutiveDay - 1) % 7) + 1;
  const todayBaseReward =
    DAILY_REWARDS.find((d) => d.day === todayCycleSlot)?.reward ?? DAILY_REWARDS[0].reward;
  const todayEffectiveReward = getEffectiveDailyReward(todayBaseReward, nextClaimConsecutiveDay);

  const renderTitle = () => {
    switch (activeSheet) {
      case 'daily':
        return { title: 'Kunlik mukofotlar', icon: <Gift className="w-5 h-5 text-amber-400" /> };
      case 'sponsors':
        return { title: 'Homiy kanallar', icon: <Send className="w-5 h-5 text-amber-400" /> };
      case 'leaderboard':
        return { title: 'Reyting jadvali', icon: <Trophy className="w-5 h-5 text-amber-400" /> };
      case 'boosts':
        return { title: 'Energiya va kuchaytirish', icon: <Zap className="w-5 h-5 text-amber-400" /> };
      case 'balance':
        return { title: 'Coin tarixi', icon: <GoldCoinIcon size={22} /> };
      case 'settings':
        return { title: 'Sozlamalar', icon: <Settings className="w-5 h-5 text-amber-400" /> };
      default:
        return { title: '', icon: null };
    }
  };

  const { title, icon } = renderTitle();

  const realLeaderboardPlayers = leaderboardData?.players ?? [];
  const currentLbUser = leaderboardData?.currentUser ?? null;
  const currentUserPrimaryCoins = currentLbUser
    ? leaderboardMode === 'monthly'
      ? currentLbUser.monthlyCoins
      : currentLbUser.totalCoins
    : leaderboardMode === 'monthly'
      ? state.balance
      : state.totalEarned;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className="w-full max-w-[430px] max-h-[84dvh] flex flex-col rounded-t-[28px] bg-[#0B0705] border-t border-x border-amber-500/45 shadow-[0_-10px_40px_rgba(255,115,0,0.24)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Drag handle */}
        <div className="pt-3 pb-1 flex justify-center shrink-0">
          <div className="w-11 h-1.5 rounded-full bg-amber-500/35" />
        </div>

        {/* Sheet Header */}
        <div className="px-5 py-3 flex items-center justify-between border-b border-amber-500/15 shrink-0">
          <div className="flex items-center gap-2.5">
            {icon}
            <h3 className="font-display text-lg font-bold text-white">{title}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Yopish"
            className="w-9 h-9 rounded-full bg-stone-900/90 border border-stone-700/70 flex items-center justify-center text-stone-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Sheet Body */}
        <div className="p-5 overflow-y-auto no-scrollbar space-y-4">
          {/* DAILY REWARDS WITH CONSECUTIVE STREAK & CUMULATIVE MULTIPLIER */}
          {activeSheet === 'daily' && (
            <>
              {/* Streak & Multiplier Summary Banner */}
              <div className="tapuz-card-wide rounded-[20px] p-4 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className="w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 bg-[#1B0F06]"
                    style={{
                      border: '1px solid rgba(255, 155, 30, 0.55)',
                      boxShadow: '0 0 14px rgba(255, 120, 0, 0.3)',
                    }}
                  >
                    <Flame className="w-6 h-6 text-amber-400" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[11px] text-stone-400">Ketma-ket kirishlar</div>
                    <div className="font-display text-xl font-bold text-white tabular-nums leading-tight">
                      {effectiveStreak} kun
                    </div>
                    <div className="text-[11px] text-stone-400 mt-0.5 tabular-nums">
                      Eng uzun seriya: {state.longestDailyStreak} kun
                    </div>
                  </div>
                </div>

                <div className="text-right shrink-0 pl-2 border-l border-amber-500/20">
                  <div className="text-[11px] text-stone-400">Bonus koeffitsiyenti</div>
                  <div className="font-display text-2xl font-extrabold text-gold-glow tabular-nums leading-tight">
                    {formatMultiplier(activeMultiplier)}
                  </div>
                  <div className="text-[10.5px] text-amber-300/90 tabular-nums mt-0.5">
                    +{Math.round((activeMultiplier - 1) * 100)}% bonus
                  </div>
                </div>
              </div>

              {streakBroken ? (
                <div className="rounded-2xl px-3.5 py-2.5 bg-amber-950/35 border border-amber-500/35 text-xs text-amber-200">
                  Bir kun o&apos;tkazib yuborilgani sababli seriya yangidan boshlandi. Har kuni qaytib keling va koeffitsiyentni 5.0x gacha oshiring!
                </div>
              ) : (
                <p className="text-xs text-stone-400">
                  Har kuni ketma-ket kiring — har bir kun mukofot koeffitsiyentingizni oshiradi (1.0x dan 5.0x gacha).
                </p>
              )}

              {/* 7-Day Cycle Grid */}
              <div className="grid grid-cols-3 gap-2.5">
                {DAILY_REWARDS.map((item) => {
                  const consecutiveDayNumber = cycleStartDay + (item.day - 1);
                  const multiplier = getStreakMultiplier(consecutiveDayNumber);
                  const multipliedReward = getEffectiveDailyReward(item.reward, consecutiveDayNumber);
                  const claimed = consecutiveDayNumber <= effectiveStreak;
                  const isCurrent = !claimedToday && consecutiveDayNumber === nextClaimConsecutiveDay;
                  const isDay7 = item.day === 7;

                  return (
                    <button
                      key={item.day}
                      type="button"
                      disabled={!isCurrent}
                      onClick={() => isCurrent && onClaimDaily()}
                      className={`rounded-[16px] p-3 flex flex-col items-center justify-center text-center transition-all ${
                        isDay7 ? 'col-span-3 flex-row justify-between px-4' : ''
                      } ${
                        claimed
                          ? 'bg-emerald-500/10 border border-emerald-500/35 opacity-90 cursor-default'
                          : isCurrent
                            ? 'tapuz-card cursor-pointer hover:brightness-110 active:scale-95'
                            : 'bg-[#120C08] border border-stone-800/80 opacity-65 cursor-not-allowed'
                      }`}
                    >
                      <div className={isDay7 ? 'flex items-center gap-3' : 'flex flex-col items-center'}>
                        <div className="flex items-center gap-1 text-[11px] font-semibold">
                          <span className="text-stone-200">{consecutiveDayNumber}-kun</span>
                          <span className="text-stone-500">·</span>
                          <span className="text-amber-400 tabular-nums">
                            {formatMultiplier(multiplier)}
                          </span>
                        </div>
                        <div className={isDay7 ? '' : 'my-1.5'}>
                          {claimed ? (
                            <div className="w-7 h-7 rounded-full bg-emerald-500/20 flex items-center justify-center text-emerald-400">
                              <Check className="w-4 h-4" />
                            </div>
                          ) : (
                            <GoldCoinIcon size={isDay7 ? 34 : 28} />
                          )}
                        </div>
                      </div>

                      <div className={isDay7 ? 'text-right' : ''}>
                        <div className="text-xs font-bold text-amber-400 tabular-nums">
                          +{formatUzNumber(multipliedReward)}
                        </div>
                        {multiplier > 1 && (
                          <div className="text-[10px] text-stone-500 line-through tabular-nums">
                            +{formatUzNumber(item.reward)}
                          </div>
                        )}
                        {isDay7 && (
                          <div className="text-[10.5px] text-stone-300 mt-0.5">
                            {claimed
                              ? 'Olingan'
                              : isCurrent
                                ? 'Super bonusni oling!'
                                : 'Haftalik super bonus'}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Claim CTA or Next-Day Countdown */}
              {!claimedToday ? (
                <button
                  type="button"
                  onClick={onClaimDaily}
                  className="w-full min-h-[48px] rounded-2xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-sm cursor-pointer active:scale-[0.98] transition-transform tabular-nums"
                >
                  {nextClaimConsecutiveDay}-kun mukofotini olish (+{formatUzNumber(todayEffectiveReward)} · {formatMultiplier(activeMultiplier)})
                </button>
              ) : (
                <div className="rounded-2xl p-3.5 bg-[#130C07] border border-amber-500/30 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-emerald-400 text-xs font-semibold">
                      <Check className="w-4 h-4" />
                      Bugungi mukofot olindi
                    </div>
                    <div className="flex items-center gap-1.5 text-xs text-stone-300 tabular-nums">
                      <CalendarClock className="w-3.5 h-3.5 text-amber-400" />
                      {countdown}
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11.5px] text-stone-400">
                    <span>
                      Ertaga qaytib keling: <strong className="text-amber-300">{effectiveStreak + 1}-kun ({formatMultiplier(nextDayMultiplier)})</strong>
                    </span>
                  </div>
                </div>
              )}
            </>
          )}

          {/* SPONSOR CHANNELS (Live PostgreSQL + Real Server getChatMember Verification) */}
          {activeSheet === 'sponsors' && (
            <>
              <p className="text-xs text-stone-400">
                Hamkor Telegram kanallarga obuna bo&apos;ling, so&apos;ng &quot;Obunani tekshirish&quot; tugmasi orqali mukofotingizni tasdiqlang.
              </p>

              {sponsorsLoading && sponsorChannels.length === 0 ? (
                <div className="text-center text-xs text-stone-400 py-6">Yuklanmoqda...</div>
              ) : sponsorChannels.length === 0 ? (
                <div className="tapuz-card-subtle rounded-[18px] p-5 text-center text-xs text-stone-400">
                  Hozircha faol homiy kanallar mavjud emas.
                </div>
              ) : (
                <div className="space-y-3">
                  {sponsorChannels.map((ch) => {
                    const verifying = verifyingSponsorId === ch.id;
                    return (
                      <div
                        key={ch.id}
                        className="tapuz-card-wide rounded-[18px] p-3.5 space-y-3"
                      >
                        <div className="flex items-start gap-3 min-w-0">
                          <div className="w-11 h-11 rounded-2xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
                            <Send className="w-5 h-5 text-amber-400" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <div className="text-sm font-semibold text-white truncate">
                                {ch.title}
                              </div>
                              <span
                                className={`text-[10px] font-bold px-2 py-0.5 rounded-md shrink-0 ${
                                  ch.isClaimed
                                    ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                                    : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                }`}
                              >
                                {ch.isClaimed ? 'Bajarildi' : 'Kutilmoqda'}
                              </span>
                            </div>
                            {ch.description && (
                              <div className="text-[11px] text-stone-400 mt-0.5 leading-snug">
                                {ch.description}
                              </div>
                            )}
                            <div className="flex items-center gap-1.5 mt-1.5">
                              <GoldCoinIcon size={14} />
                              <span className="text-xs font-bold text-amber-400 tabular-nums">
                                +{formatUzNumber(ch.rewardAmount)} TapCoin
                              </span>
                              <span className="text-stone-600">·</span>
                              <span className="text-[11px] text-stone-400 font-mono truncate">
                                {ch.telegramUsername}
                              </span>
                            </div>
                          </div>
                        </div>

                        {ch.isClaimed ? (
                          <div className="w-full min-h-[38px] rounded-xl bg-emerald-500/12 border border-emerald-500/30 text-emerald-400 text-xs font-bold flex items-center justify-center gap-1.5">
                            <Check className="w-4 h-4" />
                            Obuna tasdiqlangan · Olindi
                          </div>
                        ) : (
                          <div className="grid grid-cols-2 gap-2">
                            <button
                              type="button"
                              onClick={() => openTelegramChannelLink(ch.inviteUrl)}
                              className="min-h-[40px] px-2.5 rounded-xl bg-[#19110A] border border-amber-500/45 text-amber-300 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 whitespace-nowrap"
                            >
                              <Send className="w-3.5 h-3.5 shrink-0" />
                              Kanalga obuna bo&apos;lish
                            </button>
                            <button
                              type="button"
                              disabled={verifying}
                              onClick={() => onVerifySponsor(ch)}
                              className="min-h-[40px] px-2.5 rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 text-black text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 disabled:opacity-55 whitespace-nowrap"
                            >
                              {verifying ? 'Tekshirilmoqda...' : 'Obunani tekshirish'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* LEADERBOARD (100% Real Server PostgreSQL Players) */}
          {activeSheet === 'leaderboard' && (
            <>
              <div className="grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-[#150E09] border border-amber-500/20">
                <button
                  type="button"
                  onClick={() => onChangeLeaderboardMode('monthly')}
                  className={`py-2 text-xs font-semibold rounded-xl cursor-pointer transition-colors ${
                    leaderboardMode === 'monthly'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  Shu oyda
                </button>
                <button
                  type="button"
                  onClick={() => onChangeLeaderboardMode('all')}
                  className={`py-2 text-xs font-semibold rounded-xl cursor-pointer transition-colors ${
                    leaderboardMode === 'all'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  Umumiy reyting
                </button>
              </div>

              {/* Current User Real Rank Card */}
              <div className="tapuz-card rounded-[16px] px-3.5 py-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-stone-300">Sizning joriy o&apos;rningiz</span>
                  {currentLbUser?.inLeaderboard && currentLbUser.rank !== null ? (
                    <span className="font-display text-sm font-bold text-amber-400 tabular-nums">
                      #{currentLbUser.rank} o&apos;rin
                    </span>
                  ) : (
                    <span className="text-xs font-semibold text-stone-400 tabular-nums">
                      Reytingda emas
                    </span>
                  )}
                </div>

                {currentLbUser?.inLeaderboard ? (
                  <div className="flex items-center justify-between gap-2 text-[11.5px] text-stone-300 tabular-nums">
                    <span className="truncate">
                      <strong className="text-white">{currentLbUser.displayName}</strong> ·{' '}
                      <span className="text-stone-400">
                        {currentLbUser.level}-daraja ({currentLbUser.levelName})
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1 font-bold text-amber-300 shrink-0">
                      <GoldCoinIcon size={14} />
                      {formatUzNumber(currentUserPrimaryCoins)}
                    </span>
                  </div>
                ) : (
                  <div className="text-[11px] text-amber-300/85 leading-snug">
                    Reytingda faqat tasdiqlangan Telegram o&apos;yinchilari qatnashadi. Ilovani rasmiy Telegram bot orqali oching.
                  </div>
                )}
              </div>

              {/* Meta Row: Total Verified Players + Refresh */}
              <div className="flex items-center justify-between gap-2 text-[11px] text-stone-400 px-0.5">
                <span className="tabular-nums">
                  {leaderboardData
                    ? `${formatUzNumber(leaderboardData.totalRealPlayers)} ta haqiqiy o'yinchi${
                        leaderboardMode === 'monthly' ? ` · ${leaderboardData.monthKey}` : ''
                      }`
                    : leaderboardLoading
                      ? 'Server bazasidan yuklanmoqda...'
                      : leaderboardError
                        ? "Ma'lumotni yuklab bo'lmadi"
                        : 'Server bazasidan yuklanmoqda...'}
                </span>
                <button
                  type="button"
                  disabled={leaderboardLoading}
                  onClick={onRefreshLeaderboard}
                  className="inline-flex items-center gap-1 text-amber-400 hover:text-amber-300 font-semibold cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${leaderboardLoading ? 'animate-spin' : ''}`} />
                  {leaderboardLoading ? 'Yangilanmoqda...' : 'Yangilash'}
                </button>
              </div>

              {leaderboardError && (
                <div className="rounded-2xl px-3.5 py-2.5 bg-rose-950/40 border border-rose-500/35 text-xs text-rose-200 flex items-center justify-between gap-2">
                  <span>{leaderboardError}</span>
                  <button
                    type="button"
                    disabled={leaderboardLoading}
                    onClick={onRefreshLeaderboard}
                    className="text-amber-300 font-semibold underline shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    Qayta
                  </button>
                </div>
              )}

              {leaderboardLoading && realLeaderboardPlayers.length === 0 ? (
                <div className="tapuz-card-subtle rounded-[16px] p-5 text-center text-xs text-stone-400">
                  Haqiqiy o&apos;yinchilar reytingi serverdan yuklanmoqda...
                </div>
              ) : realLeaderboardPlayers.length === 0 && !leaderboardError ? (
                <div className="tapuz-card-subtle rounded-[16px] p-5 text-center space-y-1.5">
                  <div className="text-xs font-semibold text-stone-200">
                    Hozircha reytingda tasdiqlangan o&apos;yinchilar yo&apos;q
                  </div>
                  <p className="text-[11px] text-stone-400 leading-relaxed">
                    Reyting jadvalida faqat Telegram orqali tasdiqlangan haqiqiy o&apos;yinchilar ko&apos;rsatiladi.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {realLeaderboardPlayers.map((player) => {
                    const rank = player.rank;
                    const isMe = player.isCurrentUser;
                    const coins =
                      leaderboardMode === 'monthly' ? player.monthlyCoins : player.totalCoins;

                    return (
                      <div
                        key={player.playerKey}
                        className={`rounded-[16px] px-3.5 py-3 flex items-center justify-between gap-3 ${
                          isMe
                            ? 'tapuz-card-wide'
                            : 'bg-[#120C08] border border-stone-800/80'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div
                            className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold tabular-nums shrink-0 ${
                              rank === 1
                                ? 'bg-amber-400 text-black'
                                : rank === 2
                                  ? 'bg-stone-300 text-black'
                                  : rank === 3
                                    ? 'bg-orange-600 text-white'
                                    : 'bg-stone-900 text-stone-400'
                            }`}
                          >
                            {rank}
                          </div>
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold text-white truncate leading-tight">
                              {player.displayName}
                              {isMe && (
                                <span className="ml-1.5 text-[10.5px] font-bold text-amber-400">
                                  (Siz)
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-stone-400 truncate mt-0.5">
                              {player.level}-daraja · {player.levelName}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <GoldCoinIcon size={16} />
                          <span className="text-[13px] font-bold text-amber-300 tabular-nums">
                            {formatUzNumber(coins)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* BOOSTS & ENERGY REFILL */}
          {activeSheet === 'boosts' && (
            <>
              <div className="flex items-center justify-between text-xs text-stone-400">
                <span>Joriy balansingiz</span>
                <span className="flex items-center gap-1.5 font-bold text-white tabular-nums">
                  <GoldCoinIcon size={16} />
                  {formatUzNumber(state.balance)} TapCoin
                </span>
              </div>

              {/* Free Daily Full Energy */}
              <div className="space-y-2">
                <div className="text-xs font-semibold text-stone-300">Bepul kunlik yordam</div>
                <button
                  type="button"
                  disabled={state.freeRefillsLeft <= 0 || state.energy >= state.maxEnergy}
                  onClick={onUseFreeRefill}
                  className={`w-full tapuz-card rounded-[18px] p-3.5 flex items-center justify-between text-left ${
                    state.freeRefillsLeft <= 0 || state.energy >= state.maxEnergy
                      ? 'opacity-55 cursor-not-allowed'
                      : 'cursor-pointer'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-11 h-11 rounded-2xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-center">
                      <Flame className="w-5 h-5 text-amber-400" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white">To&apos;liq energiya</div>
                      <div className="text-xs text-stone-400 tabular-nums">
                        {state.freeRefillsLeft} / 3 ta qoldi · Bepul
                      </div>
                    </div>
                  </div>
                  <span className="px-3 py-1.5 rounded-xl bg-amber-500 text-black text-xs font-bold whitespace-nowrap">
                    To&apos;ldirish
                  </span>
                </button>
              </div>

              {/* Permanent Upgrades */}
              <div className="space-y-2.5">
                <div className="text-xs font-semibold text-stone-300">Doimiy kuchaytirgichlar</div>

                {/* Tap Power */}
                <button
                  type="button"
                  disabled={state.balance < tapPowerCost}
                  onClick={() => onUpgradeTapPower(tapPowerCost)}
                  className={`w-full tapuz-card-wide rounded-[18px] p-3.5 flex items-center justify-between text-left ${
                    state.balance < tapPowerCost ? 'opacity-55 cursor-not-allowed' : 'cursor-pointer'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-11 h-11 rounded-2xl bg-amber-500/12 border border-amber-500/35 flex items-center justify-center">
                      <GlowingBoltIcon size={22} />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white">Bosish kuchi</div>
                      <div className="text-xs text-stone-400">
                        +1 TapCoin har bosishda · {state.tapPowerLevel}-daraja
                      </div>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="flex items-center gap-1 justify-end text-xs font-bold text-amber-400 tabular-nums">
                      <GoldCoinIcon size={14} />
                      {formatUzNumber(tapPowerCost)}
                    </div>
                    <div className="text-[10.5px] text-stone-400 mt-0.5">Kuchaytirish</div>
                  </div>
                </button>

                {/* Energy Limit */}
                <button
                  type="button"
                  disabled={state.balance < energyLimitCost}
                  onClick={() => onUpgradeEnergyLimit(energyLimitCost)}
                  className={`w-full tapuz-card-wide rounded-[18px] p-3.5 flex items-center justify-between text-left ${
                    state.balance < energyLimitCost ? 'opacity-55 cursor-not-allowed' : 'cursor-pointer'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-11 h-11 rounded-2xl bg-amber-500/12 border border-amber-500/35 flex items-center justify-center">
                      <BatteryCharging className="w-5 h-5 text-amber-400" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white">Energiya sig&apos;imi</div>
                      <div className="text-xs text-stone-400">
                        +50 maksimal energiya · {state.energyLimitLevel}-daraja
                      </div>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="flex items-center gap-1 justify-end text-xs font-bold text-amber-400 tabular-nums">
                      <GoldCoinIcon size={14} />
                      {formatUzNumber(energyLimitCost)}
                    </div>
                    <div className="text-[10.5px] text-stone-400 mt-0.5">Kuchaytirish</div>
                  </div>
                </button>

                {/* Recharge Speed */}
                <button
                  type="button"
                  disabled={state.balance < rechargeCost || state.rechargeSpeedLevel >= 5}
                  onClick={() => onUpgradeRechargeSpeed(rechargeCost)}
                  className={`w-full tapuz-card-wide rounded-[18px] p-3.5 flex items-center justify-between text-left ${
                    state.balance < rechargeCost || state.rechargeSpeedLevel >= 5
                      ? 'opacity-55 cursor-not-allowed'
                      : 'cursor-pointer'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-11 h-11 rounded-2xl bg-amber-500/12 border border-amber-500/35 flex items-center justify-center">
                      <Zap className="w-5 h-5 text-amber-400" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white">Tiklanish tezligi</div>
                      <div className="text-xs text-stone-400">
                        +{state.rechargeRate}/soniya · {state.rechargeSpeedLevel}-daraja
                      </div>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    {state.rechargeSpeedLevel >= 5 ? (
                      <span className="text-xs font-bold text-emerald-400">Maksimal</span>
                    ) : (
                      <>
                        <div className="flex items-center gap-1 justify-end text-xs font-bold text-amber-400 tabular-nums">
                          <GoldCoinIcon size={14} />
                          {formatUzNumber(rechargeCost)}
                        </div>
                        <div className="text-[10.5px] text-stone-400 mt-0.5">Kuchaytirish</div>
                      </>
                    )}
                  </div>
                </button>
              </div>
            </>
          )}

          {/* BALANCE & COMPLETE COIN TRANSACTION HISTORY */}
          {activeSheet === 'balance' && (
            <CoinHistorySection
              userToken={userToken}
              refreshSignal={balanceRefreshSignal}
              fallbackBalance={state.balance}
            />
          )}

          {/* SETTINGS */}
          {activeSheet === 'settings' && (
            <>
              <div className="space-y-2.5">
                {(
                  [
                    {
                      key: 'sound' as const,
                      label: 'Tovush effektlari',
                      desc: 'Tanga bosilganda va bonus olganda ovoz',
                      Icon: Volume2,
                    },
                    {
                      key: 'haptics' as const,
                      label: 'Tebranish (Haptics)',
                      desc: 'Har bosishda yengil tebranish hissi',
                      Icon: Smartphone,
                    },
                    {
                      key: 'animations' as const,
                      label: 'Bosish animatsiyasi',
                      desc: 'Uchqunlar va +TapCoin effektlari',
                      Icon: Sparkles,
                    },
                  ] as const
                ).map(({ key, label, desc, Icon }) => {
                  const enabled = state.settings[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => onToggleSetting(key)}
                      className="w-full tapuz-card-subtle rounded-[18px] p-3.5 flex items-center justify-between text-left cursor-pointer"
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl bg-amber-500/12 border border-amber-500/30 flex items-center justify-center">
                          <Icon className="w-5 h-5 text-amber-400" />
                        </div>
                        <div>
                          <div className="text-sm font-semibold text-white">{label}</div>
                          <div className="text-[11px] text-stone-400">{desc}</div>
                        </div>
                      </div>
                      <div
                        className={`w-11 h-6 rounded-full p-0.5 transition-colors ${
                          enabled ? 'bg-amber-500' : 'bg-stone-700'
                        }`}
                      >
                        <div
                          className={`w-5 h-5 rounded-full bg-white transition-transform ${
                            enabled ? 'translate-x-5' : 'translate-x-0'
                          }`}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="pt-2 border-t border-stone-800/80 space-y-2.5">
                {isTelegramAdmin && (
                  <button
                    type="button"
                    onClick={onOpenAdmin}
                    className="w-full tapuz-card-wide rounded-[18px] p-3.5 flex items-center justify-between text-left cursor-pointer"
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-center">
                        <ShieldAlert className="w-5 h-5 text-amber-400" />
                      </div>
                      <div>
                        <div className="text-sm font-semibold text-white">Admin nazorat paneli</div>
                        <div className="text-[11px] text-stone-400">
                          Soxta hisoblar auditi, homiy kanallar va referal tekshiruvi
                        </div>
                      </div>
                    </div>
                    <ChevronRight className="w-4 h-4 text-amber-400" />
                  </button>
                )}

                <div className="rounded-2xl px-3.5 py-2.5 bg-[#120C08] border border-stone-800/80 text-[11px] text-stone-400 text-center">
                  Hisobingiz, balansingiz va energiya holatingiz serverda xavfsiz saqlanadi.
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
