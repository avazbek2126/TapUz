import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Award,
  BarChart3,
  Bell,
  CheckCircle2,
  ChevronRight,
  ClipboardCheck,
  ClipboardList,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserX,
  X,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import {
  AdminFraudCasesOverviewResponse,
  AdminOverviewResponse,
  AdminSponsorsOverviewResponse,
  AdminStatisticsResponse,
  AdminTasksOverviewResponse,
  AdminUserRecord,
  AdminUserRewardsListResponse,
  dismissFlaggedUser,
  fetchAdminFraudCases,
  fetchAdminOverview,
  fetchAdminSponsors,
  fetchAdminStatistics,
  fetchAdminTasks,
  fetchAdminUserRewards,
  fetchTelegramBotStatus,
  loginAdminWithTelegram,
  recalculateReferrals,
  removeConfirmedFakeUser,
  restoreUser,
  runServerAudit,
  setupTelegramWebhook,
  suspendUser,
  TelegramWebhookStatus,
} from '../services/api';
import { AdminFraudSection } from './AdminFraudSection';
import { AdminNotificationsSection } from './AdminNotificationsSection';
import { AdminSponsorsSection } from './AdminSponsorsSection';
import { AdminStatisticsSection } from './AdminStatisticsSection';
import { AdminTasksSection } from './AdminTasksSection';
import { AdminUserRewardsSection } from './AdminUserRewardsSection';

interface AdminPanelSheetProps {
  open: boolean;
  userToken: string | null;
  isTelegramAdmin: boolean;
  adminToken: string | null;
  onSetAdminToken: (token: string | null) => void;
  onClose: () => void;
  onRefreshUserData: () => void;
  onNotify: (msg: string) => void;
}

type FilterKey = 'flagged' | 'suspended' | 'active' | 'removed' | 'all';

interface PendingConfirm {
  type: 'suspend' | 'remove' | 'recalculate';
  user?: AdminUserRecord;
}

const ACTION_LABELS_UZ: Record<string, string> = {
  ADMIN_INITIALIZED: 'Admin paroli sozlandi',
  ADMIN_TELEGRAM_LOGIN: 'Telegram Admin (1011130669) tizimga kirdi',
  TELEGRAM_WEBHOOK_SET: 'Telegram bot webhook ulandi',
  AUDIT_RUN: "Foydalanuvchilar auditi o'tkazildi",
  USER_DISMISSED: 'Hisob halol deb tasdiqlandi',
  USER_SUSPENDED: "Hisob vaqtincha to'xtatildi",
  USER_RESTORED: 'Hisob qayta tiklandi',
  USER_REMOVED: "Soxta hisob o'chirildi",
  REFERRALS_RECALCULATED: 'Referal bonuslari qayta hisoblandi',
  SPONSOR_CHANNEL_CREATED: "Homiy kanal qo'shildi",
  SPONSOR_CHANNEL_UPDATED: 'Homiy kanal yangilandi',
  SPONSOR_CHANNEL_TOGGLED: "Homiy kanal holati o'zgartirildi",
  SPONSOR_CHANNEL_ARCHIVED: 'Homiy kanal arxivlandi',
  SPONSOR_CHANNEL_RESTORED: 'Homiy kanal arxivdan tiklandi',
  SPONSOR_REWARD_CLAIMED: 'Homiy kanal mukofoti tasdiqlandi',
  ADMIN_USER_REWARDED: 'Foydalanuvchiga maxsus mukofot berildi',
  ADMIN_REWARD_ANNOUNCEMENT_SENT: "@tapuz_news kanaliga mukofot e'loni yuborildi",
  ADMIN_REWARD_ANNOUNCEMENT_FAILED: "@tapuz_news kanaliga e'lon yuborishda xatolik",
  ADMIN_REWARD_ANNOUNCEMENT_RETRIED: "@tapuz_news e'loni qayta yuborildi",
  TASK_CREATED: "Yangi vazifa qo'shildi",
  TASK_UPDATED: 'Vazifa yangilandi',
  TASK_TOGGLED: "Vazifa holati o'zgartirildi",
  TASK_ARCHIVED: 'Vazifa arxivlandi',
  TASK_RESTORED: 'Vazifa arxivdan tiklandi',
  TASK_REORDERED: 'Vazifalar tartibi yangilandi',
  ADMIN_NOTIFICATION_SENT: 'Telegram bildirishnoma yuborildi',
  FRAUD_CASE_REVIEWED: "Anti-fraud holati ko'rib chiqildi",
  FRAUD_FALSE_POSITIVE_DISMISSED: 'Soxta signal bekor qilindi',
  USER_REWARD_RESTRICTED: 'Mukofot olish vaqtincha cheklandi',
  USER_ACCESS_RESTORED: 'Foydalanuvchi ruxsati tiklandi',
};

export const AdminPanelSheet: React.FC<AdminPanelSheetProps> = ({
  open,
  userToken,
  isTelegramAdmin,
  adminToken,
  onSetAdminToken,
  onClose,
  onRefreshUserData,
  onNotify,
}) => {
  const [authError, setAuthError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(false);

  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [statistics, setStatistics] = useState<AdminStatisticsResponse | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [sponsorsOverview, setSponsorsOverview] = useState<AdminSponsorsOverviewResponse | null>(null);
  const [tasksOverview, setTasksOverview] = useState<AdminTasksOverviewResponse | null>(null);
  const [rewardsOverview, setRewardsOverview] = useState<AdminUserRewardsListResponse | null>(null);
  const [fraudOverview, setFraudOverview] = useState<AdminFraudCasesOverviewResponse | null>(null);
  const [fraudLoading, setFraudLoading] = useState(false);
  const [botStatus, setBotStatus] = useState<TelegramWebhookStatus | null>(null);
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [section, setSection] = useState<
    'stats' | 'notifications' | 'fraud' | 'users' | 'tasks' | 'rewards' | 'sponsors' | 'logs'
  >('users');
  const [sponsorCreateTrigger, setSponsorCreateTrigger] = useState(0);
  const [taskCreateTrigger, setTaskCreateTrigger] = useState(0);
  const [filter, setFilter] = useState<FilterKey>('flagged');
  const [lastAuditNote, setLastAuditNote] = useState<string | null>(null);

  const sectionAnchorRef = useRef<HTMLDivElement | null>(null);

  // Destructive confirmation dialog state
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [actionNote, setActionNote] = useState('');

  const loadStatistics = useCallback(
    async (token: string) => {
      setStatsLoading(true);
      setStatsError(null);
      try {
        const statsData = await fetchAdminStatistics(token);
        setStatistics(statsData);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Failed to load statistics from server';
        if (msg.includes('ruxsat') || msg.includes('403')) {
          onSetAdminToken(null);
        }
        setStatsError(msg);
      } finally {
        setStatsLoading(false);
      }
    },
    [onSetAdminToken],
  );

  const loadFraudCases = useCallback(async (token: string) => {
    setFraudLoading(true);
    try {
      const data = await fetchAdminFraudCases(token);
      setFraudOverview(data);
    } catch {
      // ignore transient error
    } finally {
      setFraudLoading(false);
    }
  }, []);

  const loadOverview = useCallback(
    async (token: string) => {
      setLoading(true);
      try {
        const [data, tgStatus, sponsorData, rewardsData, tasksData, fraudData] = await Promise.all([
          fetchAdminOverview(token),
          fetchTelegramBotStatus(token).catch(() => null),
          fetchAdminSponsors(token).catch(() => null),
          fetchAdminUserRewards(token).catch(() => null),
          fetchAdminTasks(token).catch(() => null),
          fetchAdminFraudCases(token).catch(() => null),
          loadStatistics(token),
        ]);
        setOverview(data);
        setBotStatus(tgStatus);
        setSponsorsOverview(sponsorData);
        setRewardsOverview(rewardsData);
        setTasksOverview(tasksData);
        if (fraudData) setFraudOverview(fraudData);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Admin ma'lumotlarini yuklashda xatolik";
        if (msg.includes('ruxsat') || msg.includes('403')) {
          onSetAdminToken(null);
        }
        setAuthError(msg);
      } finally {
        setLoading(false);
      }
    },
    [loadStatistics, onSetAdminToken],
  );

  const handleTelegramAdminLogin = useCallback(async () => {
    setAuthError(null);
    setAuthLoading(true);
    try {
      const res = await loginAdminWithTelegram(userToken);
      onSetAdminToken(res.token);
      onNotify(`Telegram Admin (${res.telegramId}) sifatida kirildi`);
      await loadOverview(res.token);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Telegram admin kirishida xatolik');
    } finally {
      setAuthLoading(false);
    }
  }, [loadOverview, onNotify, onSetAdminToken, userToken]);

  const autoLoginAttemptedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      autoLoginAttemptedRef.current = false;
      return;
    }
    if (!isTelegramAdmin) return;
    if (adminToken) {
      loadOverview(adminToken);
    } else if (!autoLoginAttemptedRef.current) {
      autoLoginAttemptedRef.current = true;
      handleTelegramAdminLogin();
    }
  }, [open, adminToken, isTelegramAdmin, loadOverview, handleTelegramAdminLogin]);

  if (!open || !isTelegramAdmin) return null;

  const openSponsorsManager = (openCreateForm = false) => {
    setSection('sponsors');
    if (openCreateForm) {
      setSponsorCreateTrigger((n) => n + 1);
    }
    window.requestAnimationFrame(() => {
      sectionAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const openTasksManager = (openCreateForm = false) => {
    setSection('tasks');
    if (openCreateForm) {
      setTaskCreateTrigger((n) => n + 1);
    }
    window.requestAnimationFrame(() => {
      sectionAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const openRewardsManager = () => {
    setSection('rewards');
    window.requestAnimationFrame(() => {
      sectionAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const openStatisticsSection = () => {
    setSection('stats');
    if (adminToken && !statsLoading) {
      loadStatistics(adminToken);
    }
    window.requestAnimationFrame(() => {
      sectionAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const openNotificationsSection = () => {
    setSection('notifications');
    window.requestAnimationFrame(() => {
      sectionAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const openFraudSection = () => {
    setSection('fraud');
    if (adminToken) {
      void loadFraudCases(adminToken);
    }
    window.requestAnimationFrame(() => {
      sectionAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const handleSetupWebhook = async () => {
    if (!adminToken || webhookBusy) return;
    setWebhookBusy(true);
    try {
      const res = await setupTelegramWebhook(adminToken);
      setBotStatus(res.status);
      onNotify('Telegram bot webhook muvaffaqiyatli ulandi!');
      await loadOverview(adminToken);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Webhookni ulashda xatolik');
    } finally {
      setWebhookBusy(false);
    }
  };

  const handleRunAudit = async () => {
    if (!adminToken || busyAction) return;
    setBusyAction(true);
    try {
      const res = await runServerAudit(adminToken);
      const s = res.summary;
      setLastAuditNote(
        `Tekshirildi: ${s.totalAudited} ta · Shubhali belgilandi: ${s.totalFlagged} ta · Halol saqlandi: ${s.legitimatePreserved} ta · Avto-o'chirish: 0`,
      );
      setFilter('flagged');
      onNotify(`Audit yakunlandi: ${s.totalFlagged} ta shubhali hisob ko'rib chiqishga qo'yildi`);
      await loadOverview(adminToken);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Audit xatosi');
    } finally {
      setBusyAction(false);
    }
  };

  const handleDismissFlag = async (user: AdminUserRecord) => {
    if (!adminToken || busyAction) return;
    setBusyAction(true);
    try {
      await dismissFlaggedUser(adminToken, user.id);
      onNotify(`${user.firstName} halol foydalanuvchi sifatida tasdiqlandi`);
      await loadOverview(adminToken);
      onRefreshUserData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Amalda xatolik');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRestoreUser = async (user: AdminUserRecord) => {
    if (!adminToken || busyAction) return;
    setBusyAction(true);
    try {
      await restoreUser(adminToken, user.id);
      onNotify(`${user.firstName} hisobi qayta tiklandi`);
      await loadOverview(adminToken);
      onRefreshUserData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Tiklashda xatolik');
    } finally {
      setBusyAction(false);
    }
  };

  const executeConfirmedAction = async () => {
    if (!adminToken || !pendingConfirm || busyAction) return;
    if (pendingConfirm.type === 'remove' && !confirmChecked) return;

    setBusyAction(true);
    try {
      if (pendingConfirm.type === 'suspend' && pendingConfirm.user) {
        const res = await suspendUser(adminToken, pendingConfirm.user.id, actionNote.trim());
        onNotify(
          `${pendingConfirm.user.firstName} to'xtatildi. Bekor qilingan referallar: ${res.recalc.revokedReferrals}`,
        );
      } else if (pendingConfirm.type === 'remove' && pendingConfirm.user) {
        const res = await removeConfirmedFakeUser(adminToken, pendingConfirm.user.id, actionNote.trim());
        onNotify(
          `Soxta hisob o'chirildi. ${res.recalc.affectedReferrers} ta taklif qiluvchi balansi qayta hisoblandi`,
        );
      } else if (pendingConfirm.type === 'recalculate') {
        const res = await recalculateReferrals(adminToken);
        onNotify(
          `Qayta hisoblandi: ${res.recalc.revokedReferrals} ta soxta referal bekor qilindi (-${formatUzNumber(res.recalc.totalRevokedAmount)} TapCoin)`,
        );
      }

      setPendingConfirm(null);
      setConfirmChecked(false);
      setActionNote('');
      await loadOverview(adminToken);
      onRefreshUserData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Amalni bajarishda xatolik');
    } finally {
      setBusyAction(false);
    }
  };

  const filteredUsers = (overview?.users ?? []).filter((u) => {
    if (filter === 'all') return true;
    return u.status === filter;
  });

  const formatDateTime = (iso: string) => {
    try {
      const d = new Date(iso);
      return d.toLocaleString('uz-UZ', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return iso;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Admin nazorat paneli"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[430px] max-h-[88dvh] flex flex-col rounded-t-[28px] bg-[#0B0705] border-t border-x border-amber-500/50 shadow-[0_-12px_44px_rgba(255,115,0,0.28)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Drag handle */}
        <div className="pt-3 pb-1 flex justify-center shrink-0">
          <div className="w-11 h-1.5 rounded-full bg-amber-500/35" />
        </div>

        {/* Header */}
        <div className="px-5 py-3 flex items-center justify-between border-b border-amber-500/15 shrink-0">
          <div className="flex items-center gap-2.5">
            <ShieldAlert className="w-5 h-5 text-amber-400" />
            <h3 className="font-display text-lg font-bold text-white">Admin nazorat paneli</h3>
          </div>
          <div className="flex items-center gap-2">
            {adminToken && (
              <button
                type="button"
                onClick={() => {
                  onSetAdminToken(null);
                  setOverview(null);
                }}
                className="text-[11px] font-semibold text-stone-400 hover:text-amber-300 cursor-pointer px-2 py-1"
              >
                Chiqish
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Yopish"
              className="w-9 h-9 rounded-full bg-stone-900/90 border border-stone-700/70 flex items-center justify-center text-stone-300 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-4 overflow-y-auto no-scrollbar space-y-4">
          {/* AUTH GATE (Verified Telegram Admin ID 1011130669 ONLY) */}
          {!adminToken ? (
            <div className="space-y-4 py-2">
              <div className="tapuz-card-wide rounded-[20px] p-4 space-y-2">
                <div className="flex items-center gap-2 text-amber-400">
                  <Lock className="w-4 h-4" />
                  <span className="text-sm font-bold">Telegram Administrator tekshiruvi</span>
                </div>
                <p className="text-xs text-stone-400 leading-relaxed">
                  Admin paneli faqat serverda tasdiqlangan Telegram administratori (ID: 1011130669)
                  uchun ochiladi.
                </p>
              </div>

              {authError && (
                <div className="rounded-xl px-3 py-2 bg-rose-950/40 border border-rose-500/40 text-xs text-rose-200">
                  {authError}
                </div>
              )}

              <button
                type="button"
                disabled={authLoading}
                onClick={handleTelegramAdminLogin}
                className="w-full min-h-[46px] rounded-2xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-sm flex items-center justify-center gap-2 cursor-pointer active:scale-[0.98] transition-transform disabled:opacity-60"
              >
                <ShieldCheck className="w-4 h-4" />
                {authLoading ? 'Tekshirilmoqda...' : 'Telegram Admin sifatida kirish'}
              </button>
            </div>
          ) : (
            <>
              {/* TOP QUICK-ACCESS CARD: STATISTIKA */}
              <div className="rounded-[20px] p-4 bg-[#150E09] border border-amber-500/45 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
                      <BarChart3 className="w-5 h-5 text-amber-400" />
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-display text-[15px] font-bold text-white leading-tight">
                        Statistika
                      </h4>
                      <div className="text-[11.5px] text-stone-400 mt-0.5 tabular-nums">
                        {statsLoading && !statistics ? (
                          <span>Loading...</span>
                        ) : statistics && statistics.totalRegisteredUsers !== null ? (
                          <>
                            <span className="text-amber-300 font-semibold">
                              {formatUzNumber(statistics.totalRegisteredUsers)} users
                            </span>
                            <span aria-hidden="true"> · </span>
                            <span>
                              {statistics.newUsersToday !== null
                                ? `${formatUzNumber(statistics.newUsersToday)} today`
                                : 'Data unavailable'}
                            </span>
                          </>
                        ) : (
                          <span>Data unavailable</span>
                        )}
                      </div>
                    </div>
                  </div>

                  {section === 'stats' && (
                    <span className="text-[11px] font-semibold text-amber-300 shrink-0 pt-1">
                      Ochiq
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={openStatisticsSection}
                  className={`w-full min-h-[44px] px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform whitespace-nowrap border ${
                    section === 'stats'
                      ? 'bg-amber-500/20 border-amber-400/60 text-amber-200'
                      : 'bg-[#1B120B] border-amber-500/35 text-amber-300 hover:bg-amber-500/10'
                  }`}
                >
                  <BarChart3 className="w-4 h-4 shrink-0" />
                  <span>Statistikani ko&apos;rish</span>
                  <ChevronRight className="w-4 h-4 shrink-0" />
                </button>
              </div>

              {/* TOP QUICK-ACCESS CARD: BILDIRISHNOMALAR (NOTIFICATIONS) */}
              <div className="rounded-[20px] p-4 bg-[#150E09] border border-amber-500/45 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
                      <Bell className="w-5 h-5 text-amber-400" />
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-display text-[15px] font-bold text-white leading-tight">
                        Bildirishnomalar
                      </h4>
                      <div className="text-[11.5px] text-stone-400 mt-0.5">
                        Telegram xabar yuborish va avtomatik bildirishnomalar
                      </div>
                    </div>
                  </div>

                  {section === 'notifications' && (
                    <span className="text-[11px] font-semibold text-amber-300 shrink-0 pt-1">
                      Ochiq
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={openNotificationsSection}
                  className={`w-full min-h-[44px] px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform whitespace-nowrap border ${
                    section === 'notifications'
                      ? 'bg-amber-500/20 border-amber-400/60 text-amber-200'
                      : 'bg-[#1B120B] border-amber-500/35 text-amber-300 hover:bg-amber-500/10'
                  }`}
                >
                  <Bell className="w-4 h-4 shrink-0" />
                  <span>Xabar yuborish va tarix</span>
                  <ChevronRight className="w-4 h-4 shrink-0" />
                </button>
              </div>

              {/* TOP QUICK-ACCESS CARD: FOYDALANUVCHINI MUKOFOTLASH */}
              <div className="rounded-[20px] p-4 bg-[#0E1320] border border-amber-500/45 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
                      <Award className="w-5 h-5 text-amber-400" />
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-display text-[15px] font-bold text-white leading-tight">
                        Foydalanuvchini mukofotlash
                      </h4>
                      <div className="text-[11.5px] text-stone-400 mt-0.5 tabular-nums">
                        <span className="text-amber-300 font-semibold">
                          {rewardsOverview?.summary.totalCount ?? 0} mukofot
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span>
                          {formatUzNumber(rewardsOverview?.summary.totalAmount ?? 0)} TAPUZ
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span>@tapuz_news</span>
                      </div>
                    </div>
                  </div>

                  {section === 'rewards' && (
                    <span className="text-[11px] font-semibold text-amber-300 shrink-0 pt-1">
                      Ochiq
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={openRewardsManager}
                  className="w-full min-h-[44px] px-3 rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform whitespace-nowrap"
                >
                  <Award className="w-4 h-4 shrink-0" />
                  <span>Foydalanuvchini mukofotlash</span>
                  <ChevronRight className="w-4 h-4 shrink-0" />
                </button>
              </div>

              {/* TOP QUICK-ACCESS BANNER: HOMIY KANALLAR (Immediate visibility for Admin 1011130669) */}
              <div className="rounded-[20px] p-4 bg-[#150E09] border border-amber-500/40 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
                      <Send className="w-5 h-5 text-amber-400" />
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-display text-[15px] font-bold text-white leading-tight">
                        Homiy kanallar
                      </h4>
                      <div className="text-[11.5px] text-stone-400 mt-0.5 tabular-nums">
                        <span className="text-emerald-400 font-semibold">
                          {sponsorsOverview?.summary.activeChannels ?? 0} faol
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span>{sponsorsOverview?.channels.length ?? 0} jami</span>
                        <span aria-hidden="true"> · </span>
                        <span>{sponsorsOverview?.summary.totalClaims ?? 0} obuna</span>
                      </div>
                    </div>
                  </div>

                  {section === 'sponsors' && (
                    <span className="text-[11px] font-semibold text-amber-300 shrink-0 pt-1">
                      Ochiq
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => openSponsorsManager(false)}
                    className={`min-h-[44px] px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform whitespace-nowrap border ${
                      section === 'sponsors'
                        ? 'bg-amber-500/20 border-amber-400/60 text-amber-200'
                        : 'bg-[#1B120B] border-amber-500/35 text-amber-300 hover:bg-amber-500/10'
                    }`}
                  >
                    <span>Boshqarish</span>
                    <ChevronRight className="w-4 h-4 shrink-0" />
                  </button>
                  <button
                    type="button"
                    onClick={() => openSponsorsManager(true)}
                    className="min-h-[44px] px-3 rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform whitespace-nowrap"
                  >
                    <Plus className="w-4 h-4 shrink-0" />
                    <span>Kanal qo&apos;shish</span>
                  </button>
                </div>
              </div>

              {/* TOP QUICK-ACCESS CARD: VAZIFALAR BOSHQARUVI */}
              <div className="rounded-[20px] p-4 bg-[#150E09] border border-amber-500/40 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
                      <ClipboardCheck className="w-5 h-5 text-amber-400" />
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-display text-[15px] font-bold text-white leading-tight">
                        Vazifalar boshqaruvi
                      </h4>
                      <div className="text-[11.5px] text-stone-400 mt-0.5 tabular-nums">
                        <span className="text-emerald-400 font-semibold">
                          {tasksOverview?.summary.activeTasks ?? 0} faol
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span>{tasksOverview?.summary.totalTasks ?? 0} jami</span>
                        <span aria-hidden="true"> · </span>
                        <span>{tasksOverview?.summary.totalCompletions ?? 0} bajarilgan</span>
                      </div>
                    </div>
                  </div>

                  {section === 'tasks' && (
                    <span className="text-[11px] font-semibold text-amber-300 shrink-0 pt-1">
                      Ochiq
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => openTasksManager(false)}
                    className={`min-h-[44px] px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform whitespace-nowrap border ${
                      section === 'tasks'
                        ? 'bg-amber-500/20 border-amber-400/60 text-amber-200'
                        : 'bg-[#1B120B] border-amber-500/35 text-amber-300 hover:bg-amber-500/10'
                    }`}
                  >
                    <span>Boshqarish</span>
                    <ChevronRight className="w-4 h-4 shrink-0" />
                  </button>
                  <button
                    type="button"
                    onClick={() => openTasksManager(true)}
                    className="min-h-[44px] px-3 rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform whitespace-nowrap"
                  >
                    <Plus className="w-4 h-4 shrink-0" />
                    <span>Yangi vazifa</span>
                  </button>
                </div>
              </div>

              {/* TOP QUICK-ACCESS CARD: ANTI-FRAUD NAZORATI */}
              <div className="rounded-[20px] p-4 bg-[#170D09] border border-amber-500/45 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
                      <ShieldAlert className="w-5 h-5 text-amber-400" />
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-display text-[15px] font-bold text-white leading-tight">
                        Anti-Fraud Nazorati
                      </h4>
                      <div className="text-[11.5px] text-stone-400 mt-0.5 tabular-nums">
                        <span className="text-amber-300 font-semibold">
                          {fraudOverview?.counts.pending ?? 0} kutilmoqda
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span className="text-rose-300">
                          {fraudOverview?.counts.restricted ?? 0} cheklangan
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span>{fraudOverview?.counts.highRisk ?? 0} yuqori xavf</span>
                      </div>
                    </div>
                  </div>

                  {section === 'fraud' && (
                    <span className="text-[11px] font-semibold text-amber-300 shrink-0 pt-1">
                      Ochiq
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={openFraudSection}
                  className={`w-full min-h-[44px] px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform whitespace-nowrap border ${
                    section === 'fraud'
                      ? 'bg-amber-500/20 border-amber-400/60 text-amber-200'
                      : 'bg-[#1B120B] border-amber-500/35 text-amber-300 hover:bg-amber-500/10'
                  }`}
                >
                  <ShieldAlert className="w-4 h-4 shrink-0" />
                  <span>Anti-Fraud panelini ochish</span>
                  <ChevronRight className="w-4 h-4 shrink-0" />
                </button>
              </div>

              {/* SUMMARY COUNTERS */}
              <div className="grid grid-cols-4 gap-2">
                <div className="rounded-2xl p-2.5 bg-[#130C08] border border-stone-800 text-center">
                  <div className="text-[10px] text-stone-400">Jami</div>
                  <div className="font-display text-base font-bold text-white tabular-nums">
                    {overview?.counts.total ?? 0}
                  </div>
                </div>
                <div className="rounded-2xl p-2.5 bg-emerald-950/25 border border-emerald-500/25 text-center">
                  <div className="text-[10px] text-emerald-300">Halol</div>
                  <div className="font-display text-base font-bold text-emerald-300 tabular-nums">
                    {overview?.counts.active ?? 0}
                  </div>
                </div>
                <div className="rounded-2xl p-2.5 bg-amber-950/35 border border-amber-500/35 text-center">
                  <div className="text-[10px] text-amber-300">Shubhali</div>
                  <div className="font-display text-base font-bold text-amber-300 tabular-nums">
                    {overview?.counts.flagged ?? 0}
                  </div>
                </div>
                <div className="rounded-2xl p-2.5 bg-rose-950/30 border border-rose-500/30 text-center">
                  <div className="text-[10px] text-rose-300">Cheklangan</div>
                  <div className="font-display text-base font-bold text-rose-300 tabular-nums">
                    {(overview?.counts.suspended ?? 0) + (overview?.counts.removed ?? 0)}
                  </div>
                </div>
              </div>

              {/* TELEGRAM BOT WEBHOOK SYNC (Admin-only control) */}
              {botStatus && (
                <div className="rounded-[18px] p-3 bg-[#130C08] border border-amber-500/30 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Send className="w-4 h-4 text-amber-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-white truncate">
                          @{botStatus.botUsername} Bot Sinxronizatsiyasi
                        </div>
                        <div className="text-[10.5px] text-stone-400">
                          {!botStatus.botConfigured
                            ? "TELEGRAM_BOT_TOKEN Settings → Secrets bo'limiga qo'shilmagan"
                            : botStatus.webhookSynced
                              ? 'Webhook faol va umumiy baza bilan sinxronlangan'
                              : 'Webhook hali ushbu serverga ulanmagan'}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!botStatus.botConfigured || webhookBusy}
                      onClick={handleSetupWebhook}
                      className="shrink-0 min-h-[40px] px-3 rounded-xl bg-amber-500/20 border border-amber-400/50 text-amber-300 text-[11px] font-bold cursor-pointer disabled:opacity-45 whitespace-nowrap"
                    >
                      {webhookBusy
                        ? 'Ulanmoqda...'
                        : botStatus.webhookSynced
                          ? 'Yangilash'
                          : 'Webhook ulash'}
                    </button>
                  </div>
                  {botStatus.lastErrorMessage && (
                    <div className="text-[10.5px] text-rose-300 break-words space-y-0.5">
                      <div>Telegram oxirgi xatosi: {botStatus.lastErrorMessage}</div>
                      <div className="text-[10px] text-stone-400">
                        Kutilayotgan yangilanishlar: {botStatus.pendingUpdateCount}
                        {botStatus.lastErrorDate
                          ? ` · Vaqt: ${new Date(botStatus.lastErrorDate).toLocaleString('uz-UZ')}`
                          : ''}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* PRIMARY ADMIN TOOLS */}
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleRunAudit}
                  className="min-h-[44px] rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 text-black font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform disabled:opacity-50 whitespace-nowrap"
                >
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  Audit o&apos;tkazish
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => {
                    setPendingConfirm({ type: 'recalculate' });
                    setConfirmChecked(false);
                  }}
                  className="min-h-[44px] rounded-xl bg-[#19110A] border border-amber-500/45 text-amber-300 font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className="w-4 h-4 shrink-0" />
                  Qayta hisoblash
                </button>
              </div>

              {lastAuditNote && (
                <div className="rounded-2xl px-3.5 py-2.5 bg-amber-950/30 border border-amber-500/35 text-[11.5px] text-amber-200 leading-snug">
                  {lastAuditNote}
                </div>
              )}

              {/* SUB-TABS */}
              <div
                ref={sectionAnchorRef}
                className="grid grid-cols-3 gap-1 p-1 rounded-2xl bg-[#150E09] border border-amber-500/20"
              >
                <button
                  type="button"
                  onClick={openStatisticsSection}
                  className={`min-h-[44px] py-2 px-1.5 text-[11px] font-semibold rounded-xl cursor-pointer transition-colors flex items-center justify-center gap-1 whitespace-nowrap ${
                    section === 'stats'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  <BarChart3 className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Statistika</span>
                </button>
                <button
                  type="button"
                  onClick={openNotificationsSection}
                  className={`min-h-[44px] py-2 px-1.5 text-[11px] font-semibold rounded-xl cursor-pointer transition-colors flex items-center justify-center gap-1 whitespace-nowrap ${
                    section === 'notifications'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  <Bell className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Xabarlar</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSection('users')}
                  className={`min-h-[44px] py-2 px-1.5 text-[11px] font-semibold rounded-xl cursor-pointer transition-colors whitespace-nowrap ${
                    section === 'users'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  A&apos;zolar
                </button>
                <button
                  type="button"
                  onClick={() => setSection('tasks')}
                  className={`min-h-[44px] py-2 px-1.5 text-[11px] font-semibold rounded-xl cursor-pointer transition-colors flex items-center justify-center gap-1 whitespace-nowrap ${
                    section === 'tasks'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  <ClipboardCheck className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Vazifa</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSection('rewards')}
                  className={`min-h-[44px] py-2 px-1.5 text-[11px] font-semibold rounded-xl cursor-pointer transition-colors flex items-center justify-center gap-1 whitespace-nowrap ${
                    section === 'rewards'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  <Award className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Mukofot</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSection('sponsors')}
                  className={`min-h-[44px] py-2 px-1.5 text-[11px] font-semibold rounded-xl cursor-pointer transition-colors flex items-center justify-center gap-1 whitespace-nowrap ${
                    section === 'sponsors'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  <Send className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Homiy</span>
                </button>
                <button
                  type="button"
                  onClick={openFraudSection}
                  className={`min-h-[40px] py-1.5 px-2 text-[11px] font-semibold rounded-xl cursor-pointer transition-colors flex items-center justify-center gap-1 whitespace-nowrap ${
                    section === 'fraud'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                  <span>Anti-Fraud</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSection('logs')}
                  className={`col-span-2 min-h-[40px] py-1.5 px-2 text-[11px] font-semibold rounded-xl cursor-pointer transition-colors flex items-center justify-center gap-1 whitespace-nowrap ${
                    section === 'logs'
                      ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  <ClipboardList className="w-3.5 h-3.5 shrink-0" />
                  <span>Audit jurnali</span>
                </button>
              </div>

              {/* SIMPLE ADMIN STATISTICS (Admin 1011130669 ONLY) */}
              {section === 'stats' && (
                <AdminStatisticsSection
                  statistics={statistics}
                  loading={statsLoading}
                  error={statsError}
                  onRefresh={() => {
                    if (adminToken) {
                      loadStatistics(adminToken);
                    }
                  }}
                />
              )}

              {/* ADMIN NOTIFICATIONS CENTER (Admin 1011130669 ONLY) */}
              {section === 'notifications' && (
                <AdminNotificationsSection
                  adminToken={adminToken}
                  onNotify={onNotify}
                  onCampaignCompleted={() => {
                    loadOverview(adminToken);
                  }}
                />
              )}

              {/* ANTI-FRAUD & SUSPICIOUS ACTIVITY PANEL (Admin 1011130669 ONLY) */}
              {section === 'fraud' && (
                <AdminFraudSection
                  adminToken={adminToken}
                  fraudOverview={fraudOverview}
                  loading={fraudLoading}
                  auditBusy={busyAction}
                  onRunAudit={handleRunAudit}
                  onRefresh={() => loadFraudCases(adminToken)}
                  onNotify={onNotify}
                  onCasesChanged={() => {
                    loadOverview(adminToken);
                    onRefreshUserData();
                  }}
                />
              )}

              {/* VAZIFALAR MANAGEMENT (Admin 1011130669 ONLY) */}
              {section === 'tasks' && (
                <AdminTasksSection
                  adminToken={adminToken}
                  openCreateTrigger={taskCreateTrigger}
                  onNotify={onNotify}
                  onTasksChanged={() => {
                    loadOverview(adminToken);
                    onRefreshUserData();
                  }}
                />
              )}

              {/* FOYDALANUVCHINI MUKOFOTLASH (Admin 1011130669 ONLY) */}
              {section === 'rewards' && (
                <AdminUserRewardsSection
                  adminToken={adminToken}
                  onNotify={onNotify}
                  onRewardIssued={() => {
                    loadOverview(adminToken);
                    onRefreshUserData();
                  }}
                />
              )}

              {/* HOMIY KANALLAR MANAGEMENT (Admin 1011130669 ONLY) */}
              {section === 'sponsors' && (
                <AdminSponsorsSection
                  adminToken={adminToken}
                  openCreateTrigger={sponsorCreateTrigger}
                  onNotify={onNotify}
                  onSponsorsChanged={() => {
                    loadOverview(adminToken);
                    onRefreshUserData();
                  }}
                />
              )}

              {/* USERS REVIEW QUEUE */}
              {section === 'users' && (
                <div className="space-y-3">
                  {/* Status Filter Row */}
                  <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                    {(
                      [
                        ['flagged', `Shubhali (${overview?.counts.flagged ?? 0})`],
                        ['suspended', `To'xtatilgan (${overview?.counts.suspended ?? 0})`],
                        ['active', `Halol (${overview?.counts.active ?? 0})`],
                        ['removed', `O'chirilgan (${overview?.counts.removed ?? 0})`],
                        ['all', 'Barchasi'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setFilter(key)}
                        className={`px-3 py-1.5 rounded-xl text-[11px] font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                          filter === key
                            ? 'bg-amber-500/25 text-amber-300 border border-amber-400/50'
                            : 'bg-[#120C08] text-stone-400 border border-stone-800 hover:text-stone-200'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {loading ? (
                    <div className="text-center text-xs text-stone-400 py-8">Yuklanmoqda...</div>
                  ) : filteredUsers.length === 0 ? (
                    <div className="rounded-2xl p-5 bg-[#120C08] border border-stone-800/80 text-center space-y-1.5">
                      <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto" />
                      <div className="text-xs font-semibold text-white">
                        Ushbu bo&apos;limda hisoblar yo&apos;q
                      </div>
                      <p className="text-[11px] text-stone-400">
                        Shubhali hisoblarni aniqlash uchun yuqoridagi &quot;Audit o&apos;tkazish&quot; tugmasini bosing.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {filteredUsers.map((u) => (
                        <div
                          key={u.id}
                          className={`rounded-[18px] p-3.5 space-y-2.5 ${
                            u.status === 'flagged'
                              ? 'bg-[#1A1008] border border-amber-500/50'
                              : u.status === 'suspended'
                                ? 'bg-[#190D0D] border border-rose-500/40'
                                : u.status === 'removed'
                                  ? 'bg-[#110B0B] border border-stone-800 opacity-65'
                                  : 'bg-[#110C08] border border-stone-800/90'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-sm font-bold text-white truncate">
                                  {u.firstName}
                                </span>
                                {u.username && (
                                  <span className="text-[11px] text-stone-400">@{u.username}</span>
                                )}
                              </div>
                              <div className="text-[11px] text-stone-400 mt-0.5 tabular-nums">
                                TG ID: {u.telegramId ?? 'Yo\'q'} ·{' '}
                                <span
                                  className={
                                    u.isTelegramVerified ? 'text-emerald-400' : 'text-rose-400'
                                  }
                                >
                                  {u.isTelegramVerified ? 'Tasdiqlangan' : 'Tasdiqlanmagan'}
                                </span>
                              </div>
                            </div>

                            <div className="text-right shrink-0">
                              <div className="text-xs font-bold text-amber-400 tabular-nums">
                                {formatUzNumber(u.balance)} TapCoin
                              </div>
                              <div className="text-[10.5px] text-stone-400 tabular-nums">
                                Xavf: {u.riskScore}/100
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center justify-between text-[11px] text-stone-400 border-t border-stone-800/80 pt-2 tabular-nums">
                            <span>Kod: {u.referralCode}</span>
                            <span>
                              Referallar: {u.creditedReferrals} faol
                              {u.revokedReferrals > 0 ? ` / ${u.revokedReferrals} bekor` : ''}
                            </span>
                            <span>Bosish: {formatUzNumber(u.totalTaps)}</span>
                          </div>

                          {/* Flag Reasons */}
                          {u.flagReasons.length > 0 && (
                            <div className="space-y-1 bg-black/45 rounded-xl p-2.5 border border-amber-500/20">
                              {u.flagReasons.map((r, i) => (
                                <div
                                  key={`${u.id}_${i}`}
                                  className="flex items-start gap-1.5 text-[11px] text-amber-200 leading-snug"
                                >
                                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                                  <span>{r.labelUz}</span>
                                </div>
                              ))}
                            </div>
                          )}

                          {/* Action Buttons */}
                          {u.status === 'flagged' && (
                            <div className="grid grid-cols-3 gap-1.5 pt-1">
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => handleDismissFlag(u)}
                                className="min-h-[36px] px-2 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer"
                              >
                                <UserCheck className="w-3.5 h-3.5" />
                                Halol
                              </button>
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => {
                                  setPendingConfirm({ type: 'suspend', user: u });
                                  setConfirmChecked(false);
                                }}
                                className="min-h-[36px] px-2 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer"
                              >
                                <UserX className="w-3.5 h-3.5" />
                                To&apos;xtatish
                              </button>
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => {
                                  setPendingConfirm({ type: 'remove', user: u });
                                  setConfirmChecked(false);
                                }}
                                className="min-h-[36px] px-2 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                O&apos;chirish
                              </button>
                            </div>
                          )}

                          {u.status === 'suspended' && (
                            <div className="grid grid-cols-2 gap-2 pt-1">
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => handleRestoreUser(u)}
                                className="min-h-[36px] px-2 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                Tiklash
                              </button>
                              <button
                                type="button"
                                disabled={busyAction}
                                onClick={() => {
                                  setPendingConfirm({ type: 'remove', user: u });
                                  setConfirmChecked(false);
                                }}
                                className="min-h-[36px] px-2 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                Soxta hisobni o&apos;chirish
                              </button>
                            </div>
                          )}

                          {u.status === 'active' && (
                            <div className="text-[11px] text-emerald-400/90 font-medium">
                              Halol foydalanuvchi · Balans himoyalangan
                            </div>
                          )}

                          {u.status === 'removed' && (
                            <div className="text-[11px] text-rose-400/90 font-medium">
                              Tasdiqlangan soxta hisob sifatida o&apos;chirilgan
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* AUDIT LOGS */}
              {section === 'logs' && (
                <div className="space-y-2">
                  {(overview?.auditLogs ?? []).length === 0 ? (
                    <div className="text-center text-xs text-stone-400 py-6">
                      Hozircha ma&apos;muriy amallar qayd etilmagan
                    </div>
                  ) : (
                    overview?.auditLogs.map((log) => (
                      <div
                        key={log.id}
                        className="rounded-[14px] p-3 bg-[#120C08] border border-stone-800/80 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-amber-300">
                            {ACTION_LABELS_UZ[log.action] ?? log.action}
                          </span>
                          <span className="text-[10.5px] text-stone-500 tabular-nums">
                            {formatDateTime(log.createdAt)}
                          </span>
                        </div>
                        <div className="text-[11px] text-stone-400 break-words">
                          Admin: {log.adminActor}
                          {log.targetUserId ? ` · Maqsad: ${log.targetUserId}` : ''}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* EXPLICIT CONFIRMATION MODAL FOR DESTRUCTIVE OPERATIONS */}
      {pendingConfirm && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          onClick={() => setPendingConfirm(null)}
        >
          <div
            className="w-full max-w-[380px] rounded-[24px] bg-[#120A07] border border-rose-500/50 p-5 space-y-4 shadow-[0_0_40px_rgba(244,63,94,0.2)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2.5 text-rose-400">
              <AlertTriangle className="w-5 h-5 shrink-0" />
              <h4 className="font-display text-base font-bold text-white">
                {pendingConfirm.type === 'remove'
                  ? "Soxta hisobni o'chirishni tasdiqlang"
                  : pendingConfirm.type === 'suspend'
                    ? "Hisobni to'xtatishni tasdiqlang"
                    : 'Referallarni qayta hisoblash'}
              </h4>
            </div>

            <p className="text-xs text-stone-300 leading-relaxed">
              {pendingConfirm.type === 'remove' && pendingConfirm.user
                ? `${pendingConfirm.user.firstName} (${pendingConfirm.user.id}) tasdiqlangan soxta hisob sifatida o'chiriladi. Unga bog'liq barcha soxta referal bonuslari bekor qilinadi, halol foydalanuvchilarning balansi esa saqlab qolinadi.`
                : pendingConfirm.type === 'suspend' && pendingConfirm.user
                  ? `${pendingConfirm.user.firstName} hisobi vaqtincha to'xtatiladi va unga bog'liq shubhali referal bonuslari muzlatiladi. Keyinchalik uni qayta tiklash mumkin.`
                  : "Barcha o'chirilgan yoki to'xtatilgan soxta hisoblarga tegishli noqonuniy referal mukofotlari qayta hisoblanadi. Halol foydalanuvchilarning balansi saqlanadi."}
            </p>

            {pendingConfirm.type !== 'recalculate' && (
              <input
                type="text"
                value={actionNote}
                onChange={(e) => setActionNote(e.target.value)}
                placeholder="Sabab / izoh (ixtiyoriy)"
                maxLength={140}
                className="w-full px-3 py-2 rounded-xl bg-black/75 border border-stone-700 text-xs text-white focus:outline-none focus:border-amber-400"
              />
            )}

            {pendingConfirm.type === 'remove' && (
              <label className="flex items-start gap-2.5 text-xs text-rose-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={confirmChecked}
                  onChange={(e) => setConfirmChecked(e.target.checked)}
                  className="mt-0.5 accent-rose-500"
                />
                <span>
                  Ushbu hisob soxta ekanligini va referal statistikasi qayta hisoblanishini tasdiqlayman
                </span>
              </label>
            )}

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => {
                  setPendingConfirm(null);
                  setConfirmChecked(false);
                  setActionNote('');
                }}
                className="min-h-[42px] rounded-xl bg-stone-800 text-stone-200 text-xs font-semibold cursor-pointer"
              >
                Bekor qilish
              </button>
              <button
                type="button"
                disabled={busyAction || (pendingConfirm.type === 'remove' && !confirmChecked)}
                onClick={executeConfirmedAction}
                className={`min-h-[42px] rounded-xl text-xs font-bold cursor-pointer disabled:opacity-45 ${
                  pendingConfirm.type === 'remove'
                    ? 'bg-rose-500 text-white'
                    : 'bg-amber-500 text-black'
                }`}
              >
                {busyAction ? 'Bajarilmoqda...' : 'Tasdiqlash'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
