import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  Flame,
  Gift,
  Globe,
  History,
  Instagram,
  KeyRound,
  MessageSquare,
  Send,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trophy,
  User,
  UserPlus,
  Users,
  Youtube,
  Zap,
} from 'lucide-react';
import {
  DAILY_REWARDS,
  formatMultiplier,
  formatUzNumber,
  getDayDiff,
  getEffectiveDailyReward,
  getLevelInfo,
  getLocalDateKey,
  getStreakMultiplier,
  LEVELS,
} from '../data/gameData';
import {
  DynamicTaskType,
  openSafeTaskUrl,
  openTelegramChannelLink,
  ReferralsMeResponse,
  RewardRestrictionNotice,
  UserDynamicTask,
  UserSponsorChannel,
} from '../services/api';
import { GameState, SheetId, TabId } from '../types';
import { GoldCoinIcon } from './Icons';
import { ReferralStatisticsSection } from './ReferralStatisticsSection';

const TikTokGlyph: React.FC<{ className?: string }> = ({ className = 'w-5 h-5' }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64 2.93 2.93 0 0 1 .88.13V9.4a6.84 6.84 0 0 0-1-.05A6.33 6.33 0 0 0 5 20.1a6.34 6.34 0 0 0 10.86-4.43v-7a8.16 8.16 0 0 0 4.77 1.52v-3.4a4.85 4.85 0 0 1-1-.1z" />
  </svg>
);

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

const RewardRestrictionBanner: React.FC<{ restriction: RewardRestrictionNotice }> = ({
  restriction,
}) => {
  const untilLabel = (() => {
    try {
      return new Date(restriction.restrictedUntil).toLocaleString('uz-UZ', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return restriction.restrictedUntil;
    }
  })();

  return (
    <div className="rounded-[20px] p-3.5 bg-[#1B0D0E] border border-rose-500/45 space-y-2">
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
        <div className="min-w-0 space-y-1">
          <div className="text-xs font-bold text-rose-200">
            Mukofot olish vaqtincha cheklangan ({untilLabel} gacha)
          </div>
          <div className="text-[11px] text-stone-300 leading-snug">
            Sabab: {restriction.reason}
          </div>
          <div className="text-[10.5px] text-stone-400 leading-snug">
            Mavjud TapCoin balansingiz va tranzaksiyalar tarixingiz saqlanib qolgan. Agar bu
            xatolik deb hisoblasangiz, qayta ko&apos;rib chiqish uchun murojaat qiling.
          </div>
        </div>
      </div>
      <button
        type="button"
        onClick={() => openTelegramChannelLink('https://t.me/tapcoin_app_bot')}
        className="w-full min-h-[38px] px-3 rounded-xl bg-rose-500/15 border border-rose-400/40 text-rose-200 text-[11px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
      >
        <ExternalLink className="w-3.5 h-3.5" />
        <span>Qayta ko&apos;rib chiqish so&apos;rovi</span>
      </button>
    </div>
  );
};

interface TasksTabViewProps {
  state: GameState;
  rewardRestriction?: RewardRestrictionNotice | null;
  dynamicTasks: UserDynamicTask[];
  tasksLoading: boolean;
  verifyingTaskId: string | null;
  validReferralCount: number;
  sponsorChannels: UserSponsorChannel[];
  sponsorsLoading: boolean;
  verifyingSponsorId: string | null;
  onClaimDaily: () => Promise<void> | void;
  onVerifySponsor: (channel: UserSponsorChannel) => Promise<void>;
  onCompleteTask: (
    task: UserDynamicTask,
    options?: { proofNote?: string; verificationCode?: string },
  ) => Promise<{ ok: boolean; pendingApproval?: boolean; message?: string }>;
  onNavigateTab: (tab: TabId) => void;
  onOpenSheet: (sheet: SheetId) => void;
}

export const TasksTabView: React.FC<TasksTabViewProps> = ({
  state,
  rewardRestriction,
  dynamicTasks,
  tasksLoading,
  verifyingTaskId,
  validReferralCount,
  sponsorChannels,
  sponsorsLoading,
  verifyingSponsorId,
  onClaimDaily,
  onVerifySponsor,
  onCompleteTask,
  onNavigateTab,
}) => {
  const [filter, setFilter] = useState<'barchasi' | 'ijtimoiy' | 'faollik'>('barchasi');
  const [claimingDaily, setClaimingDaily] = useState(false);
  const [countdown, setCountdown] = useState<string>(getTimeUntilMidnight);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [proofInputs, setProofInputs] = useState<Record<string, string>>({});
  const [codeInputs, setCodeInputs] = useState<Record<string, string>>({});
  const [taskFeedback, setTaskFeedback] = useState<Record<string, { ok: boolean; text: string }>>(
    {},
  );

  useEffect(() => {
    setCountdown(getTimeUntilMidnight());
    const id = window.setInterval(() => {
      setCountdown(getTimeUntilMidnight());
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  // Consecutive daily login & cumulative multiplier calculation (matches server rules)
  const todayKey = getLocalDateKey();
  const dayGap = state.lastDailyClaimDate ? getDayDiff(state.lastDailyClaimDate, todayKey) : null;
  const claimedToday = dayGap === 0;
  const streakBroken = dayGap !== null && dayGap > 1 && state.dailyStreak > 0;
  const effectiveStreak = streakBroken ? 0 : state.dailyStreak;

  const nextClaimConsecutiveDay = effectiveStreak + 1;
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

  const handleDailyClaimClick = async () => {
    if (claimedToday || claimingDaily) return;
    setClaimingDaily(true);
    try {
      await onClaimDaily();
    } finally {
      setClaimingDaily(false);
    }
  };

  const filteredTasks = dynamicTasks.filter((t) => {
    if (filter === 'barchasi') return true;
    return t.category === filter || t.category === 'barchasi';
  });

  const handleStartTask = (task: UserDynamicTask) => {
    if (task.targetUrl) {
      openSafeTaskUrl(task.targetUrl);
      if (
        task.verificationMethod === 'manual_approval' ||
        task.verificationMethod === 'verification_code'
      ) {
        setExpandedTaskId(task.id);
      }
      return;
    }
    if (task.taskType === 'invite_friends') {
      onNavigateTab('friends');
      return;
    }
    if (task.taskType === 'tap_milestone') {
      onNavigateTab('home');
      return;
    }
    setExpandedTaskId(task.id);
  };

  const handleVerifyTask = async (task: UserDynamicTask) => {
    if (task.isCompleted || task.submissionStatus === 'pending' || verifyingTaskId) return;

    if (task.verificationMethod === 'verification_code') {
      const code = (codeInputs[task.id] ?? '').trim();
      if (!code) {
        setExpandedTaskId(task.id);
        setTaskFeedback((prev) => ({
          ...prev,
          [task.id]: { ok: false, text: 'Maxfiy tasdiqlash kodini kiriting' },
        }));
        return;
      }
      const res = await onCompleteTask(task, { verificationCode: code });
      if (res.message) {
        setTaskFeedback((prev) => ({
          ...prev,
          [task.id]: { ok: res.ok, text: res.message! },
        }));
      }
      if (res.ok) {
        setExpandedTaskId(null);
      }
      return;
    }

    if (task.verificationMethod === 'manual_approval') {
      if (expandedTaskId !== task.id) {
        setExpandedTaskId(task.id);
        return;
      }
      const proofNote = (proofInputs[task.id] ?? '').trim();
      const res = await onCompleteTask(task, { proofNote });
      if (res.message) {
        setTaskFeedback((prev) => ({
          ...prev,
          [task.id]: { ok: res.ok, text: res.message! },
        }));
      }
      if (res.ok) {
        setExpandedTaskId(null);
      }
      return;
    }

    const res = await onCompleteTask(task);
    if (res.message) {
      setTaskFeedback((prev) => ({
        ...prev,
        [task.id]: { ok: res.ok, text: res.message! },
      }));
    }
  };

  const renderTaskIcon = (type: DynamicTaskType) => {
    const cls = 'w-5 h-5 text-amber-400';
    switch (type) {
      case 'telegram_channel':
        return <Send className={cls} />;
      case 'telegram_group':
        return <Users className={cls} />;
      case 'telegram_discussion':
        return <MessageSquare className={cls} />;
      case 'youtube_subscribe':
      case 'youtube_like':
      case 'youtube_watch':
      case 'youtube':
        return <Youtube className={cls} />;
      case 'instagram_follow':
      case 'instagram_like':
      case 'instagram_visit':
      case 'instagram':
        return <Instagram className={cls} />;
      case 'tiktok_follow':
      case 'tiktok_like':
      case 'tiktok_watch':
        return <TikTokGlyph className={cls} />;
      case 'website_visit':
        return <Globe className={cls} />;
      case 'invite_friends':
        return <UserPlus className={cls} />;
      case 'tap_milestone':
        return <Zap className={cls} />;
      default:
        return <Star className={cls} />;
    }
  };

  const completedCount = dynamicTasks.filter((t) => t.isCompleted).length;

  return (
    <div className="px-4 pt-2 pb-6 space-y-5">
      <div className="flex items-end justify-between">
        <div>
          <h2 className="font-display text-2xl font-bold text-white tracking-tight">Vazifalar</h2>
          <p className="text-xs text-stone-400 mt-0.5">
            Kunlik mukofotlar, homiy kanallar va qo&apos;shimcha vazifalar
          </p>
        </div>
        <span className="text-xs text-amber-400 font-semibold tabular-nums">
          {completedCount} / {dynamicTasks.length} bajarildi
        </span>
      </div>

      {rewardRestriction?.active && <RewardRestrictionBanner restriction={rewardRestriction} />}

      {/* KUNLIK MUKOFOTLAR (MOVED INTO VAZIFALAR — FULL STREAK, HISTORY & ANTI-DUPLICATE PROTECTION) */}
      <section className="space-y-3" aria-label="Kunlik mukofotlar">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Gift className="w-4 h-4 text-amber-400" />
            <h3 className="font-display text-base font-bold text-white tracking-tight">
              Kunlik mukofotlar
            </h3>
          </div>
          <span
            className={`text-[11px] font-semibold tabular-nums ${
              claimedToday ? 'text-emerald-400' : 'text-amber-400'
            }`}
          >
            {claimedToday ? 'Bugun olindi' : `${nextClaimConsecutiveDay}-kun tayyor`}
          </span>
        </div>

        {/* Streak & Multiplier Summary Banner */}
        <div className="tapuz-card-wide rounded-[20px] p-3.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 bg-[#1B0F06]"
              style={{
                border: '1px solid rgba(255, 155, 30, 0.55)',
                boxShadow: '0 0 14px rgba(255, 120, 0, 0.3)',
              }}
            >
              <Flame className="w-5 h-5 text-amber-400" />
            </div>
            <div className="min-w-0">
              <div className="text-[11px] text-stone-400">Ketma-ket kirishlar</div>
              <div className="font-display text-lg font-bold text-white tabular-nums leading-tight">
                {effectiveStreak} kun
              </div>
              <div className="text-[11px] text-stone-400 mt-0.5 tabular-nums">
                Eng uzun seriya: {state.longestDailyStreak} kun
              </div>
            </div>
          </div>

          <div className="text-right shrink-0 pl-2.5 border-l border-amber-500/20">
            <div className="text-[11px] text-stone-400">Koeffitsiyent</div>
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
        <div className="grid grid-cols-3 gap-2">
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
                disabled={!isCurrent || claimingDaily}
                onClick={() => isCurrent && handleDailyClaimClick()}
                className={`rounded-[16px] p-2.5 flex flex-col items-center justify-center text-center transition-all ${
                  isDay7 ? 'col-span-3 flex-row justify-between px-4 py-3' : ''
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
                      <GoldCoinIcon size={isDay7 ? 32 : 26} />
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

        {/* Claim CTA or Already-Claimed Status + Midnight Countdown */}
        {!claimedToday ? (
          <button
            type="button"
            disabled={claimingDaily}
            onClick={handleDailyClaimClick}
            className="w-full min-h-[46px] rounded-2xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-sm cursor-pointer active:scale-[0.98] transition-transform disabled:opacity-60 tabular-nums"
          >
            {claimingDaily
              ? 'Yuklanmoqda...'
              : `${nextClaimConsecutiveDay}-kun mukofotini olish (+${formatUzNumber(todayEffectiveReward)} · ${formatMultiplier(activeMultiplier)})`}
          </button>
        ) : (
          <div className="rounded-2xl p-3.5 bg-[#130C07] border border-amber-500/30 space-y-2">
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
                Ertaga qaytib keling:{' '}
                <strong className="text-amber-300">
                  {effectiveStreak + 1}-kun ({formatMultiplier(nextDayMultiplier)})
                </strong>
              </span>
              {state.lastDailyClaimDate && (
                <span className="text-[10.5px] text-stone-500 tabular-nums">
                  {state.lastDailyClaimDate}
                </span>
              )}
            </div>
          </div>
        )}
      </section>

      {/* LIVE SPONSOR CHANNELS SECTION (Real Server-Side getChatMember Verification) */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Send className="w-4 h-4 text-amber-400" />
            <h3 className="font-display text-base font-bold text-white tracking-tight">
              Homiy kanallar
            </h3>
          </div>
          <span className="text-[11px] text-amber-400/90 font-semibold tabular-nums">
            {sponsorChannels.filter((c) => c.isClaimed).length} / {sponsorChannels.length} bajarildi
          </span>
        </div>

        {sponsorsLoading && sponsorChannels.length === 0 ? (
          <div className="tapuz-card-subtle rounded-[18px] p-4 text-center text-xs text-stone-400">
            Homiy kanallar yuklanmoqda...
          </div>
        ) : sponsorChannels.length === 0 ? (
          <div className="tapuz-card-subtle rounded-[18px] p-4 text-center text-xs text-stone-400">
            Hozircha faol homiy kanallar mavjud emas. Yangi kampaniyalar tez orada qo&apos;shiladi!
          </div>
        ) : (
          <div className="space-y-2.5">
            {sponsorChannels.map((ch) => {
              const isVerifying = verifyingSponsorId === ch.id;
              return (
                <div
                  key={ch.id}
                  className="tapuz-card-wide rounded-[18px] p-3.5 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex items-start gap-3 min-w-0">
                      <div className="w-11 h-11 rounded-2xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0 mt-0.5">
                        <Send className="w-5 h-5 text-amber-400" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[14px] font-semibold text-white leading-snug">
                            {ch.title}
                          </span>
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                              ch.isClaimed
                                ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                                : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                            }`}
                          >
                            {ch.isClaimed ? 'Bajarildi' : 'Kutilmoqda'}
                          </span>
                        </div>
                        {ch.description && (
                          <p className="text-xs text-stone-400 mt-1 leading-snug">
                            {ch.description}
                          </p>
                        )}
                        <div className="flex items-center gap-1.5 mt-1.5">
                          <GoldCoinIcon size={15} />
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
                  </div>

                  {ch.isClaimed ? (
                    <div className="w-full min-h-[38px] rounded-xl bg-emerald-500/12 border border-emerald-500/30 text-emerald-400 text-xs font-bold flex items-center justify-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4" />
                      Obuna tasdiqlangan · Mukofot olindi
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => openTelegramChannelLink(ch.inviteUrl)}
                        className="min-h-[40px] px-2.5 rounded-xl bg-[#19110A] border border-amber-500/45 text-amber-300 font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform hover:bg-amber-500/10 whitespace-nowrap"
                      >
                        <Send className="w-3.5 h-3.5 shrink-0" />
                        Kanalga obuna bo&apos;lish
                      </button>
                      <button
                        type="button"
                        disabled={isVerifying}
                        onClick={() => onVerifySponsor(ch)}
                        className="min-h-[40px] px-2.5 rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform disabled:opacity-55 whitespace-nowrap"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                        {isVerifying ? 'Tekshirilmoqda...' : 'Obunani tekshirish'}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Filter Tabs */}
      <div className="grid grid-cols-3 gap-1.5 p-1 rounded-2xl bg-[#120C08] border border-amber-500/20">
        {(
          [
            ['barchasi', 'Barchasi'],
            ['ijtimoiy', 'Ijtimoiy'],
            ['faollik', 'Faollik'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`py-2 text-xs font-semibold rounded-xl transition-colors cursor-pointer whitespace-nowrap ${
              filter === key
                ? 'bg-gradient-to-r from-amber-500 to-orange-500 text-black shadow-sm'
                : 'text-stone-400 hover:text-stone-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Dynamic Tasks List (Live from PostgreSQL) */}
      <div className="space-y-2.5">
        {tasksLoading && dynamicTasks.length === 0 ? (
          <div className="tapuz-card-subtle rounded-[18px] p-5 text-center text-xs text-stone-400">
            Vazifalar yuklanmoqda...
          </div>
        ) : filteredTasks.length === 0 ? (
          <div className="tapuz-card-subtle rounded-[18px] p-5 text-center text-xs text-stone-400">
            Ushbu bo&apos;limda hozircha faol vazifalar mavjud emas.
          </div>
        ) : (
          filteredTasks.map((task) => {
            const isDone = task.isCompleted || state.completedTasks.includes(task.id);
            const isPendingApproval = !isDone && task.submissionStatus === 'pending';
            const isRejected = !isDone && task.submissionStatus === 'rejected';
            const isVerifying = verifyingTaskId === task.id;
            const isExpanded = expandedTaskId === task.id;
            const feedback = taskFeedback[task.id];

            const isTapTask = task.verificationMethod === 'tap_milestone' && task.targetTaps;
            const isRefTask =
              task.verificationMethod === 'referral_milestone' && task.targetReferrals;

            const tapProgress = isTapTask
              ? Math.min(100, Math.round((state.totalTaps / task.targetTaps!) * 100))
              : null;
            const refProgress = isRefTask
              ? Math.min(100, Math.round((validReferralCount / task.targetReferrals!) * 100))
              : null;

            const tapReady = !isTapTask || state.totalTaps >= task.targetTaps!;
            const refReady = !isRefTask || validReferralCount >= task.targetReferrals!;
            const milestoneReady = tapReady && refReady;

            const verificationHint =
              task.verificationMethod === 'telegram_member'
                ? 'Telegram Bot tekshiruvi'
                : task.verificationMethod === 'tap_milestone'
                  ? 'Tap hisoblagichi'
                  : task.verificationMethod === 'referral_milestone'
                    ? 'Referal hisoblagichi'
                    : task.verificationMethod === 'verification_code'
                      ? 'Maxfiy kod'
                      : 'Admin tasdiqlaydi';

            return (
              <div
                key={task.id}
                className="tapuz-card-wide rounded-[18px] p-3.5 space-y-3"
              >
                <div className="flex items-start gap-3 min-w-0">
                  <div className="w-11 h-11 rounded-2xl bg-amber-500/12 border border-amber-500/30 flex items-center justify-center shrink-0 mt-0.5">
                    {renderTaskIcon(task.taskType)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-[13.5px] font-semibold text-white leading-snug">
                        {task.title}
                      </div>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-md shrink-0 whitespace-nowrap ${
                          isDone
                            ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                            : isPendingApproval
                              ? 'bg-amber-500/15 text-amber-300 border border-amber-500/35'
                              : isRejected
                                ? 'bg-rose-500/15 text-rose-300 border border-rose-500/35'
                                : 'bg-stone-900/90 text-stone-400 border border-stone-700/70'
                        }`}
                      >
                        {isDone
                          ? 'Bajarildi'
                          : isPendingApproval
                            ? 'Tekshiruvda'
                            : isRejected
                              ? 'Rad etildi'
                              : verificationHint}
                      </span>
                    </div>

                    {task.description && (
                      <p className="text-[11.5px] text-stone-400 mt-1 leading-snug">
                        {task.description}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs mt-1.5">
                      <span className="inline-flex items-center gap-1 font-bold text-amber-400 tabular-nums">
                        <GoldCoinIcon size={15} />+{formatUzNumber(task.rewardAmount)}
                      </span>
                      {isTapTask && (
                        <>
                          <span className="text-stone-600">·</span>
                          <span className="text-stone-300 text-[11px] tabular-nums">
                            {Math.min(state.totalTaps, task.targetTaps!)} / {task.targetTaps} bosish
                          </span>
                        </>
                      )}
                      {isRefTask && (
                        <>
                          <span className="text-stone-600">·</span>
                          <span className="text-stone-300 text-[11px] tabular-nums">
                            {Math.min(validReferralCount, task.targetReferrals!)} /{' '}
                            {task.targetReferrals} do&apos;st
                          </span>
                        </>
                      )}
                    </div>

                    {tapProgress !== null && !isDone && (
                      <div className="mt-2 h-1.5 w-full rounded-full bg-stone-800 overflow-hidden">
                        <div
                          className="h-full gold-progress-fill rounded-full transition-all duration-300"
                          style={{ width: `${tapProgress}%` }}
                        />
                      </div>
                    )}

                    {refProgress !== null && !isDone && (
                      <div className="mt-2 h-1.5 w-full rounded-full bg-stone-800 overflow-hidden">
                        <div
                          className="h-full gold-progress-fill rounded-full transition-all duration-300"
                          style={{ width: `${refProgress}%` }}
                        />
                      </div>
                    )}
                  </div>
                </div>

                {/* Rejected admin note */}
                {isRejected && task.submissionAdminNote && (
                  <div className="rounded-xl px-3 py-2 bg-rose-950/35 border border-rose-500/35 text-[11px] text-rose-200 flex items-start gap-2">
                    <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                    <span>
                      <strong>Admin izohi:</strong> {task.submissionAdminNote}
                    </span>
                  </div>
                )}

                {/* Inline verification feedback */}
                {feedback && !isDone && (
                  <div
                    className={`rounded-xl px-3 py-2 text-[11px] leading-snug border ${
                      feedback.ok
                        ? 'bg-emerald-950/30 border-emerald-500/35 text-emerald-200'
                        : 'bg-rose-950/35 border-rose-500/35 text-rose-200'
                    }`}
                  >
                    {feedback.text}
                  </div>
                )}

                {/* Completed / Pending / Action Controls */}
                {isDone ? (
                  <div className="w-full min-h-[38px] rounded-xl bg-emerald-500/12 border border-emerald-500/30 text-emerald-400 text-xs font-bold flex items-center justify-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" />
                    Vazifa bajarildi · Mukofot olindi
                  </div>
                ) : isPendingApproval ? (
                  <div className="w-full min-h-[38px] rounded-xl bg-amber-500/12 border border-amber-500/35 text-amber-300 text-xs font-semibold flex items-center justify-center gap-1.5 px-3 text-center">
                    <Clock className="w-4 h-4 shrink-0" />
                    Admin tasdiqlashi kutilmoqda
                  </div>
                ) : (
                  <div className="space-y-2">
                    {/* Expandable Verification Code Input */}
                    {task.verificationMethod === 'verification_code' && isExpanded && (
                      <div className="flex gap-2">
                        <div className="relative flex-1">
                          <KeyRound className="w-3.5 h-3.5 text-amber-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                          <input
                            type="text"
                            maxLength={64}
                            value={codeInputs[task.id] ?? ''}
                            onChange={(e) =>
                              setCodeInputs((prev) => ({ ...prev, [task.id]: e.target.value }))
                            }
                            placeholder="Maxfiy kodni kiriting..."
                            className="w-full min-h-[40px] pl-8 pr-3 rounded-xl bg-[#0B0705] border border-amber-500/40 text-xs text-white font-mono placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={isVerifying}
                          onClick={() => handleVerifyTask(task)}
                          className="min-h-[40px] px-3.5 rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 text-black text-xs font-bold cursor-pointer active:scale-95 transition-transform disabled:opacity-55 whitespace-nowrap"
                        >
                          {isVerifying ? 'Tekshirilmoqda...' : 'Tasdiqlash'}
                        </button>
                      </div>
                    )}

                    {/* Expandable Manual Approval Proof Input */}
                    {task.verificationMethod === 'manual_approval' && isExpanded && (
                      <div className="space-y-2 rounded-xl p-2.5 bg-[#0D0906] border border-amber-500/25">
                        <input
                          type="text"
                          maxLength={240}
                          value={proofInputs[task.id] ?? ''}
                          onChange={(e) =>
                            setProofInputs((prev) => ({ ...prev, [task.id]: e.target.value }))
                          }
                          placeholder="Profil @username yoki bajarilganligi haqida izoh (ixtiyoriy)"
                          className="w-full min-h-[38px] px-3 rounded-xl bg-[#0B0705] border border-stone-700 text-xs text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                        />
                        <button
                          type="button"
                          disabled={isVerifying}
                          onClick={() => handleVerifyTask(task)}
                          className="w-full min-h-[40px] rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform disabled:opacity-55"
                        >
                          <ShieldCheck className="w-4 h-4" />
                          {isVerifying ? 'Yuborilmoqda...' : "Admin tekshiruviga yuborish"}
                        </button>
                      </div>
                    )}

                    {/* 2-Button Action Row: Complete Task + Verify Task */}
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => handleStartTask(task)}
                        className="min-h-[40px] px-2.5 rounded-xl bg-[#19110A] border border-amber-500/45 text-amber-300 font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform hover:bg-amber-500/10 whitespace-nowrap"
                      >
                        <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                        Vazifani bajarish
                      </button>

                      <button
                        type="button"
                        disabled={isVerifying || !milestoneReady}
                        onClick={() => {
                          if (
                            (task.verificationMethod === 'verification_code' ||
                              task.verificationMethod === 'manual_approval') &&
                            !isExpanded
                          ) {
                            setExpandedTaskId(task.id);
                            return;
                          }
                          void handleVerifyTask(task);
                        }}
                        className={`min-h-[40px] px-2.5 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 transition-all whitespace-nowrap ${
                          milestoneReady
                            ? 'bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black hover:brightness-110 active:scale-95 cursor-pointer disabled:opacity-55'
                            : 'bg-stone-900 text-stone-500 border border-stone-800 cursor-not-allowed'
                        }`}
                      >
                        <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                        {isVerifying
                          ? 'Tekshirilmoqda...'
                          : !milestoneReady
                            ? 'Jarayonda'
                            : task.verificationMethod === 'manual_approval'
                              ? isRejected
                                ? 'Qayta yuborish'
                                : 'Tekshirish'
                              : task.verificationMethod === 'verification_code'
                                ? 'Kodni kiritish'
                                : 'Tekshirish'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

interface FriendsTabViewProps {
  userToken: string | null;
  referralData: ReferralsMeResponse | null;
  referralLoading: boolean;
  referralRefreshSignal?: number;
  authError: string | null;
  authMode: 'telegram_verified' | 'preview_session' | 'google_linked' | null;
  onApplyReferralCode: (code: string) => Promise<{ ok: boolean; message: string }>;
  onNotify: (msg: string) => void;
}

export const FriendsTabView: React.FC<FriendsTabViewProps> = ({
  userToken,
  referralData,
  referralLoading: _referralLoading,
  referralRefreshSignal = 0,
  authError,
  authMode,
  onApplyReferralCode,
  onNotify,
}) => {
  const [copied, setCopied] = useState(false);
  const [codeInput, setCodeInput] = useState('');
  const [applyBusy, setApplyBusy] = useState(false);
  const [applyFeedback, setApplyFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const referralCode = referralData?.referralCode ?? 'Yuklanmoqda...';
  const referralLink = referralData?.referralLink ?? '';

  const copyTextReliably = async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  };

  const handleCopy = async () => {
    if (!referralData?.referralLink) return;
    await copyTextReliably(referralLink);
    setCopied(true);
    onNotify('Taklif havolasi nusxalandi!');
    window.setTimeout(() => setCopied(false), 2200);
  };

  const handleShare = async () => {
    if (!referralData?.referralLink) return;
    if (navigator.share) {
      try {
        await navigator.share({
          title: 'TapUz — Bosing, Ishlang, O\'sing',
          text: "TapUz o'yiniga qo'shiling va tasdiqlangan Telegram hisob orqali +2,500 TapCoin bonus oling!",
          url: referralLink,
        });
        return;
      } catch {
        // User cancelled or unsupported
      }
    }
    handleCopy();
  };

  const handleApplySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = codeInput.trim();
    if (!trimmed || applyBusy) return;
    setApplyBusy(true);
    setApplyFeedback(null);
    const res = await onApplyReferralCode(trimmed);
    setApplyFeedback({ ok: res.ok, text: res.message });
    if (res.ok) {
      setCodeInput('');
    }
    setApplyBusy(false);
  };

  return (
    <div className="px-4 pt-2 pb-6 space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="font-display text-2xl font-bold text-white tracking-tight">
            Do&apos;stlarni taklif qiling
          </h2>
          <p className="text-xs text-stone-400 mt-0.5">
            Har bir tasdiqlangan Telegram do&apos;st uchun server orqali bonus oling
          </p>
        </div>
        {referralData?.isTelegramVerified && (
          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-400 whitespace-nowrap pt-1">
            <ShieldCheck className="w-3.5 h-3.5" />
            Tasdiqlangan
          </span>
        )}
      </div>

      {/* Bonus Tiers */}
      <div className="grid grid-cols-2 gap-3">
        <div className="tapuz-card-left rounded-[18px] p-3.5">
          <div className="flex items-center gap-2 text-amber-400 mb-1.5">
            <UserPlus className="w-4 h-4" />
            <span className="text-xs font-semibold">Oddiy do&apos;st</span>
          </div>
          <div className="flex items-center gap-1.5">
            <GoldCoinIcon size={18} />
            <span className="font-display text-lg font-bold text-white tabular-nums">+2,500</span>
          </div>
          <p className="text-[11px] text-stone-400 mt-1">Tasdiqlangan Telegram uchun</p>
        </div>

        <div className="tapuz-card-right rounded-[18px] p-3.5">
          <div className="flex items-center gap-2 text-amber-300 mb-1.5">
            <Star className="w-4 h-4" />
            <span className="text-xs font-semibold">Telegram Premium</span>
          </div>
          <div className="flex items-center gap-1.5">
            <GoldCoinIcon size={18} />
            <span className="font-display text-lg font-bold text-white tabular-nums">+5,000</span>
          </div>
          <p className="text-[11px] text-stone-400 mt-1">Ikki karra katta bonus</p>
        </div>
      </div>

      {/* Unique Referral Code & Link Card */}
      <div className="tapuz-card-wide rounded-[20px] p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-stone-400">Shaxsiy taklif havolangiz</span>
          <span className="text-xs text-amber-400 font-semibold font-mono tabular-nums">
            Kod: {referralCode}
          </span>
        </div>

        <div className="px-3 py-2.5 rounded-xl bg-black/75 border border-amber-500/30 text-xs text-stone-100 font-mono break-all select-all">
          {referralLink ||
            (authError
              ? authError
              : 'Shaxsiy havola serverdan yuklanmoqda...')}
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            disabled={!referralData}
            onClick={handleCopy}
            className="min-h-[44px] rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-xs flex items-center justify-center gap-2 cursor-pointer active:scale-95 transition-transform disabled:opacity-50"
          >
            {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
            {copied ? 'Nusxalandi' : 'Havolani nusxalash'}
          </button>
          <button
            type="button"
            disabled={!referralData}
            onClick={handleShare}
            className="min-h-[44px] rounded-xl bg-[#19110A] border border-amber-500/45 text-amber-300 font-semibold text-xs flex items-center justify-center gap-2 cursor-pointer active:scale-95 transition-transform hover:bg-amber-500/10 disabled:opacity-50"
          >
            <Share2 className="w-4 h-4" />
            Ulashish
          </button>
        </div>

        <div className="flex items-center justify-between text-[11px] text-stone-400 pt-1 border-t border-amber-500/15 tabular-nums">
          <span>
            Jami referal daromadi:{' '}
            <strong className="text-amber-400">
              {formatUzNumber(referralData?.referralEarnings ?? 0)} TapCoin
            </strong>
          </span>
          <span>
            {authMode === 'telegram_verified' ? 'Telegram WebApp' : 'Server himoyalangan'}
          </span>
        </div>
      </div>

      {/* Referrer Attribution Box (Server-validated: blocks self-referrals & duplicates) */}
      <div className="tapuz-card-subtle rounded-[18px] p-3.5 space-y-2.5">
        {referralData?.referredBy ? (
          <div className="flex items-center justify-between text-xs">
            <span className="text-stone-400">Sizni taklif qilgan:</span>
            <span className="font-semibold text-emerald-400">
              {referralData.referredBy.name} ({referralData.referredBy.code})
            </span>
          </div>
        ) : (
          <form onSubmit={handleApplySubmit} className="space-y-2">
            <div className="text-xs font-semibold text-white">Do&apos;stingiz kodini kiritish</div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
                placeholder="Masalan: TZ3N7Q5R8W"
                maxLength={24}
                className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-black/75 border border-amber-500/30 text-xs text-white font-mono focus:outline-none focus:border-amber-400"
              />
              <button
                type="submit"
                disabled={applyBusy || codeInput.trim().length < 4}
                className="min-h-[36px] px-3.5 rounded-xl bg-amber-500/20 border border-amber-400/50 text-amber-300 text-xs font-bold cursor-pointer disabled:opacity-45 whitespace-nowrap"
              >
                {applyBusy ? '...' : 'Tasdiqlash'}
              </button>
            </div>
            {applyFeedback && (
              <div
                className={`text-[11px] ${
                  applyFeedback.ok ? 'text-emerald-400' : 'text-rose-300'
                }`}
              >
                {applyFeedback.text}
              </div>
            )}
          </form>
        )}
      </div>

      {/* Complete Referral Statistics & Paginated Histories (PostgreSQL authoritative) */}
      <ReferralStatisticsSection
        userToken={userToken}
        refreshSignal={referralRefreshSignal}
      />
    </div>
  );
};

interface ProfileTabViewProps {
  state: GameState;
  rewardRestriction?: RewardRestrictionNotice | null;
  totalTasksCount: number;
  validReferralCount: number;
  isTelegramAdmin: boolean;
  onOpenSheet: (sheet: SheetId) => void;
  onUpdateName: (name: string) => void;
}

export const ProfileTabView: React.FC<ProfileTabViewProps> = ({
  state,
  rewardRestriction,
  totalTasksCount,
  validReferralCount,
  isTelegramAdmin,
  onOpenSheet,
  onUpdateName,
}) => {
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(state.userName);

  const levelInfo = getLevelInfo(state.balance);
  const nextTarget = levelInfo.nextCoins ?? levelInfo.minCoins;
  const levelProgress = levelInfo.nextCoins
    ? Math.min(
        100,
        Math.max(
          0,
          Math.round(((state.balance - levelInfo.minCoins) / (levelInfo.nextCoins - levelInfo.minCoins)) * 100),
        ),
      )
    : 100;

  const handleSaveName = () => {
    const cleaned = draftName.trim();
    if (cleaned.length >= 2) {
      onUpdateName(cleaned);
    } else {
      setDraftName(state.userName);
    }
    setEditingName(false);
  };

  return (
    <div className="px-4 pt-2 pb-6 space-y-4">
      {rewardRestriction?.active && <RewardRestrictionBanner restriction={rewardRestriction} />}

      {/* User Identity Card */}
      <div className="tapuz-card-wide rounded-[22px] p-4 flex items-center gap-3.5">
        <div
          className="w-16 h-16 rounded-full flex items-center justify-center shrink-0 bg-[#181310]"
          style={{
            boxShadow:
              '0 0 0 2px rgba(255, 155, 30, 0.78), 0 0 18px rgba(255, 120, 0, 0.35)',
          }}
        >
          <User className="w-8 h-8 text-amber-400" />
        </div>
        <div className="min-w-0 flex-1">
          {editingName ? (
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                maxLength={20}
                autoFocus
                onKeyDown={(e) => e.key === 'Enter' && handleSaveName()}
                className="w-full px-2.5 py-1.5 rounded-lg bg-black/80 border border-amber-500/50 text-sm text-white focus:outline-none"
              />
              <button
                type="button"
                onClick={handleSaveName}
                className="px-3 py-1.5 rounded-lg bg-amber-500 text-black text-xs font-bold cursor-pointer"
              >
                Saqlash
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <h2 className="font-display text-xl font-bold text-white truncate">
                {state.userName}
              </h2>
              <button
                type="button"
                onClick={() => {
                  setDraftName(state.userName);
                  setEditingName(true);
                }}
                className="text-[11px] text-amber-400/90 hover:text-amber-300 cursor-pointer"
              >
                Tahrirlash
              </button>
            </div>
          )}
          <div className="text-xs text-amber-400 font-semibold mt-0.5">
            {levelInfo.level}-daraja · {levelInfo.name} ligasi
          </div>
          <div className="mt-2 h-1.5 w-full rounded-full bg-stone-800 overflow-hidden">
            <div
              className="h-full gold-progress-fill rounded-full"
              style={{ width: `${levelProgress}%` }}
            />
          </div>
          <div className="flex justify-between text-[10.5px] text-stone-400 mt-1 tabular-nums">
            <span>{formatUzNumber(state.balance)} TapCoin</span>
            <span>{levelInfo.nextCoins ? formatUzNumber(nextTarget) : 'Maksimal'}</span>
          </div>
        </div>
      </div>

      {/* Authorized Admin Entry — Visible ONLY to verified Telegram Admin ID 1011130669 */}
      {isTelegramAdmin && (
        <button
          type="button"
          onClick={() => onOpenSheet('admin')}
          className="w-full tapuz-card-wide rounded-[18px] p-3.5 flex items-center justify-between cursor-pointer hover:brightness-110 active:scale-[0.99] transition-all border border-amber-400/60"
        >
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-400/50 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-5 h-5 text-amber-400" />
            </div>
            <div className="text-left">
              <div className="text-sm font-bold text-white">Admin nazorat paneli</div>
              <div className="text-[11px] text-amber-300/90">
                Mukofotlash, homiy kanallar, audit va bot webhook
              </div>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-amber-400 shrink-0" />
        </button>
      )}

      {/* 4 Key Stats */}
      <div className="grid grid-cols-2 gap-3">
        <div className="tapuz-card-subtle rounded-[18px] p-3.5">
          <div className="text-xs text-stone-400">Jami bosishlar</div>
          <div className="font-display text-xl font-bold text-white tabular-nums mt-1">
            {formatUzNumber(state.totalTaps)}
          </div>
        </div>
        <div className="tapuz-card-subtle rounded-[18px] p-3.5">
          <div className="text-xs text-stone-400">Har bosishda</div>
          <div className="font-display text-xl font-bold text-amber-400 tabular-nums mt-1">
            +{state.tapPower} TapCoin
          </div>
        </div>
        <div className="tapuz-card-subtle rounded-[18px] p-3.5">
          <div className="text-xs text-stone-400">Bajarilgan vazifalar</div>
          <div className="font-display text-xl font-bold text-white tabular-nums mt-1">
            {state.completedTasks.length} / {totalTasksCount}
          </div>
        </div>
        <div className="tapuz-card-subtle rounded-[18px] p-3.5">
          <div className="text-xs text-stone-400">Taklif qilinganlar</div>
          <div className="font-display text-xl font-bold text-white tabular-nums mt-1">
            {validReferralCount} nafar
          </div>
        </div>
        <button
          type="button"
          onClick={() => onOpenSheet('daily')}
          className="col-span-2 tapuz-card-subtle rounded-[18px] px-3.5 py-3 flex items-center justify-between text-left cursor-pointer hover:border-amber-500/45 transition-colors"
        >
          <div>
            <div className="text-xs text-stone-400">Ketma-ket kirish seriyasi</div>
            <div className="font-display text-base font-bold text-white tabular-nums mt-0.5">
              {(() => {
                const gap = state.lastDailyClaimDate
                  ? getDayDiff(state.lastDailyClaimDate, getLocalDateKey())
                  : null;
                const activeStreak = gap !== null && gap > 1 ? 0 : state.dailyStreak;
                return `${activeStreak} kun (Rekord: ${state.longestDailyStreak} kun)`;
              })()}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[11px] text-stone-400">Koeffitsiyent</div>
            <div className="font-display text-lg font-extrabold text-amber-400 tabular-nums">
              {(() => {
                const gap = state.lastDailyClaimDate
                  ? getDayDiff(state.lastDailyClaimDate, getLocalDateKey())
                  : null;
                const activeStreak = gap !== null && gap > 1 ? 0 : state.dailyStreak;
                return formatMultiplier(getStreakMultiplier(Math.max(1, activeStreak)));
              })()}
            </div>
          </div>
        </button>
      </div>

      {/* Quick Actions */}
      <div className="grid grid-cols-2 gap-3">
        <button
          type="button"
          onClick={() => onOpenSheet('boosts')}
          className="tapuz-card rounded-[18px] p-3.5 flex items-center justify-between cursor-pointer"
        >
          <div className="flex items-center gap-2.5">
            <Zap className="w-5 h-5 text-amber-400" />
            <span className="text-xs font-semibold text-white">Kuchaytirish</span>
          </div>
          <ChevronRight className="w-4 h-4 text-amber-400" />
        </button>

        <button
          type="button"
          onClick={() => onOpenSheet('leaderboard')}
          className="tapuz-card rounded-[18px] p-3.5 flex items-center justify-between cursor-pointer"
        >
          <div className="flex items-center gap-2.5">
            <Trophy className="w-5 h-5 text-amber-400" />
            <span className="text-xs font-semibold text-white">Reyting</span>
          </div>
          <ChevronRight className="w-4 h-4 text-amber-400" />
        </button>

        <button
          type="button"
          onClick={() => onOpenSheet('balance')}
          className="col-span-2 tapuz-card-wide rounded-[18px] p-3.5 flex items-center justify-between cursor-pointer hover:brightness-110 active:scale-[0.99] transition-all"
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
              <History className="w-4.5 h-4.5 text-amber-400" />
            </div>
            <div className="text-left">
              <div className="text-xs font-semibold text-white">Coin tarixi</div>
              <div className="text-[10.5px] text-stone-400">
                Barcha kirim, chiqim va mukofotlar tarixi
              </div>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-amber-400 shrink-0" />
        </button>
      </div>

      {/* Levels Roadmap */}
      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-white">Darajalar tizimi</h3>
        <div className="space-y-2">
          {LEVELS.map((lvl) => {
            const unlocked = state.balance >= lvl.minCoins;
            const isCurrent = lvl.level === levelInfo.level;
            return (
              <div
                key={lvl.level}
                className={`rounded-[16px] px-3.5 py-2.5 flex items-center justify-between ${
                  isCurrent
                    ? 'tapuz-card-wide'
                    : 'bg-[#0E0A07] border border-stone-800/80'
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <CheckCircle2
                    className={`w-4 h-4 ${
                      unlocked ? 'text-amber-400' : 'text-stone-600'
                    }`}
                  />
                  <span className={`text-xs font-semibold ${unlocked ? 'text-white' : 'text-stone-500'}`}>
                    {lvl.level}-daraja · {lvl.name}
                  </span>
                </div>
                <span className="text-xs text-stone-400 tabular-nums">
                  {formatUzNumber(lvl.minCoins)}+ TapCoin
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
