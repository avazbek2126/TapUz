import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  Info,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  UserCheck,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import {
  AdminFraudCaseRecord,
  AdminFraudCasesOverviewResponse,
  dismissFraudCaseApi,
  FraudRiskLevel,
  markFraudCaseReviewedApi,
  restoreFraudCaseApi,
  restrictFraudCaseApi,
} from '../services/api';

interface AdminFraudSectionProps {
  adminToken: string;
  fraudOverview: AdminFraudCasesOverviewResponse | null;
  loading: boolean;
  onRefresh: () => Promise<void> | void;
  onRunAudit: () => Promise<void> | void;
  auditBusy: boolean;
  onNotify: (msg: string) => void;
  onCasesChanged: () => void;
}

type FraudFilterKey = 'pending' | 'restricted' | 'high' | 'medium' | 'reviewed' | 'all';

interface ConfirmFraudModal {
  type: 'restrict' | 'restore';
  item: AdminFraudCaseRecord;
}

const RISK_BADGE: Record<FraudRiskLevel, { label: string; cls: string }> = {
  low: {
    label: 'Past xavf',
    cls: 'bg-sky-500/15 border-sky-500/40 text-sky-300',
  },
  medium: {
    label: "O'rta xavf",
    cls: 'bg-amber-500/20 border-amber-400/50 text-amber-300',
  },
  high: {
    label: 'Yuqori xavf',
    cls: 'bg-rose-500/20 border-rose-500/50 text-rose-300',
  },
};

const REVIEW_STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  none: { label: 'Kuzatuvda', cls: 'bg-stone-800 border-stone-700 text-stone-300' },
  pending: { label: 'Kutilmoqda', cls: 'bg-amber-950/60 border-amber-500/45 text-amber-300' },
  reviewed: { label: "Ko'rib chiqilgan", cls: 'bg-sky-950/60 border-sky-500/45 text-sky-300' },
  dismissed: { label: 'Soxta signal', cls: 'bg-emerald-950/60 border-emerald-500/45 text-emerald-300' },
  restricted: { label: 'Cheklangan', cls: 'bg-rose-950/70 border-rose-500/50 text-rose-300' },
  restored: { label: 'Tiklangan', cls: 'bg-emerald-950/60 border-emerald-500/45 text-emerald-300' },
};

const DURATION_OPTIONS = [
  { hours: 24, label: '24 soat' },
  { hours: 72, label: '3 kun (72 soat)' },
  { hours: 168, label: '7 kun' },
  { hours: 720, label: '30 kun' },
];

export const AdminFraudSection: React.FC<AdminFraudSectionProps> = ({
  adminToken,
  fraudOverview,
  loading,
  onRefresh,
  onRunAudit,
  auditBusy,
  onNotify,
  onCasesChanged,
}) => {
  const [filter, setFilter] = useState<FraudFilterKey>('pending');
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [showRules, setShowRules] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  const [modal, setModal] = useState<ConfirmFraudModal | null>(null);
  const [restrictReason, setRestrictReason] = useState('');
  const [restrictHours, setRestrictHours] = useState(24);
  const [restoreNote, setRestoreNote] = useState('');
  const [confirmChecked, setConfirmChecked] = useState(false);

  const cases = fraudOverview?.cases ?? [];

  const filteredCases = cases.filter((c) => {
    if (filter === 'all') return true;
    if (filter === 'pending') return c.reviewStatus === 'pending' || c.reviewStatus === 'none';
    if (filter === 'restricted') return Boolean(c.rewardRestriction?.active);
    if (filter === 'high') return c.riskLevel === 'high';
    if (filter === 'medium') return c.riskLevel === 'medium';
    if (filter === 'reviewed') {
      return (
        c.reviewStatus === 'reviewed' ||
        c.reviewStatus === 'dismissed' ||
        c.reviewStatus === 'restored'
      );
    }
    return true;
  });

  const formatDateTime = (iso: string | null) => {
    if (!iso) return '—';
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

  const handleMarkReviewed = async (item: AdminFraudCaseRecord) => {
    if (busyUserId) return;
    setBusyUserId(item.userId);
    try {
      await markFraudCaseReviewedApi(adminToken, item.userId);
      onNotify(`${item.displayName} holati "Ko'rib chiqilgan" deb belgilandi`);
      await onRefresh();
      onCasesChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Amalni bajarishda xatolik');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDismissFalsePositive = async (item: AdminFraudCaseRecord) => {
    if (busyUserId) return;
    setBusyUserId(item.userId);
    try {
      await dismissFraudCaseApi(adminToken, item.userId, 'Admin tomonidan soxta signal deb topildi');
      onNotify(`${item.displayName} soxta signal sifatida tozalandi (balans saqlandi)`);
      await onRefresh();
      onCasesChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Bekor qilishda xatolik');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleConfirmModalSubmit = async () => {
    if (!modal || busyUserId || !confirmChecked) return;
    setBusyUserId(modal.item.userId);
    try {
      if (modal.type === 'restrict') {
        const cleanReason = restrictReason.trim();
        if (cleanReason.length < 3) {
          onNotify('Cheklash sababini aniq yozing (kamida 3 ta belgi)');
          setBusyUserId(null);
          return;
        }
        await restrictFraudCaseApi(adminToken, modal.item.userId, cleanReason, restrictHours);
        onNotify(
          `${modal.item.displayName} uchun mukofot olish ${restrictHours} soatga vaqtincha cheklandi`,
        );
      } else {
        await restoreFraudCaseApi(
          adminToken,
          modal.item.userId,
          restoreNote.trim() || "Admin ko'rib chiqishidan so'ng tiklandi",
        );
        onNotify(`${modal.item.displayName} mukofot ruxsati tiklandi`);
      }

      setModal(null);
      setRestrictReason('');
      setRestoreNote('');
      setConfirmChecked(false);
      await onRefresh();
      onCasesChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Amalni bajarishda xatolik');
    } finally {
      setBusyUserId(null);
    }
  };

  return (
    <div className="space-y-3">
      {/* Header + Controls */}
      <div className="rounded-[18px] p-3.5 bg-[#150E09] border border-amber-500/40 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-400" />
              <h4 className="font-display text-sm font-bold text-white">
                Anti-Fraud va Xavfsizlik Nazorati
              </h4>
            </div>
            <p className="text-[11px] text-stone-400 mt-0.5 leading-snug">
              Avtomatik bloklash va balans yechish yo&apos;q — barcha cheklovlar faqat admin
              tasdig&apos;i bilan qo&apos;llanadi.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              void onRefresh();
            }}
            disabled={loading}
            aria-label="Holatlarni yangilash"
            className="w-9 h-9 rounded-xl bg-[#1F140B] border border-amber-500/35 flex items-center justify-center text-amber-300 cursor-pointer shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-4 gap-1.5 text-center">
          <div className="rounded-xl p-2 bg-[#100A06] border border-amber-500/25">
            <div className="text-[10px] text-amber-300">Kutilmoqda</div>
            <div className="font-display text-sm font-bold text-white tabular-nums">
              {fraudOverview?.counts.pending ?? 0}
            </div>
          </div>
          <div className="rounded-xl p-2 bg-rose-950/30 border border-rose-500/30">
            <div className="text-[10px] text-rose-300">Cheklangan</div>
            <div className="font-display text-sm font-bold text-rose-200 tabular-nums">
              {fraudOverview?.counts.restricted ?? 0}
            </div>
          </div>
          <div className="rounded-xl p-2 bg-rose-950/20 border border-rose-500/25">
            <div className="text-[10px] text-rose-300">Yuqori xavf</div>
            <div className="font-display text-sm font-bold text-white tabular-nums">
              {fraudOverview?.counts.highRisk ?? 0}
            </div>
          </div>
          <div className="rounded-xl p-2 bg-emerald-950/25 border border-emerald-500/25">
            <div className="text-[10px] text-emerald-300">Tiklangan</div>
            <div className="font-display text-sm font-bold text-emerald-200 tabular-nums">
              {(fraudOverview?.counts.dismissed ?? 0) + (fraudOverview?.counts.restored ?? 0)}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={auditBusy}
            onClick={() => {
              void onRunAudit();
            }}
            className="flex-1 min-h-[40px] rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 text-black font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <ShieldCheck className="w-4 h-4 shrink-0" />
            <span>{auditBusy ? 'Tekshirilmoqda...' : "To'liq tizim auditi"}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowRules((v) => !v)}
            className="min-h-[40px] px-3 rounded-xl bg-[#1D130B] border border-amber-500/35 text-amber-200 text-xs font-semibold flex items-center gap-1 cursor-pointer"
          >
            <Info className="w-3.5 h-3.5" />
            <span>Qoidalar</span>
          </button>
        </div>

        {showRules && fraudOverview && (
          <div className="rounded-xl p-3 bg-black/55 border border-amber-500/25 text-[11px] text-stone-300 space-y-1.5 leading-relaxed">
            <div className="font-semibold text-amber-300">
              Amaldagi chegara va himoya qoidalari:
            </div>
            <div>
              • Xavf darajalari: Past (0–{fraudOverview.thresholds.lowMax}), O&apos;rta (
              {fraudOverview.thresholds.mediumMin}–{fraudOverview.thresholds.highMin - 1}), Yuqori (
              {fraudOverview.thresholds.highMin}+)
            </div>
            <div>
              • Tap cheklovi: {fraudOverview.tapLimits.maxRequestsPerWindow} so&apos;rov /{' '}
              {Math.round(fraudOverview.tapLimits.rateWindowMs / 1000)}s,{' '}
              {fraudOverview.tapLimits.maxTapsPer60s} tap/daqiqa, bot-timing &le;{' '}
              {fraudOverview.tapLimits.botTimingMaxStdDevMs}ms
            </div>
            <div>
              • Referal oqimi: &ge; {fraudOverview.referralLimits.burstShortCount} taklif / 10 daqiqa
              yoki &ge; {fraudOverview.referralLimits.burstHourCount} taklif / 1 soat
            </div>
            <div className="text-emerald-300">
              • Halol foydalanuvchi himoyasi: Umumiy Wi-Fi/qurilma yolg&apos;iz o&apos;zi belgi
              qo&apos;ymaydi ({fraudOverview.referralLimits.sharedDeviceInfoPoints} ball — past
              kontekst). Avtomatik ban/balans yechish yo&apos;q.
            </div>
          </div>
        )}
      </div>

      {/* Filters */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
        {(
          [
            ['pending', `Kutilmoqda (${fraudOverview?.counts.pending ?? 0})`],
            ['restricted', `Cheklangan (${fraudOverview?.counts.restricted ?? 0})`],
            ['high', `Yuqori (${fraudOverview?.counts.highRisk ?? 0})`],
            ['medium', `O'rta (${fraudOverview?.counts.mediumRisk ?? 0})`],
            [
              'reviewed',
              `Hal qilingan (${(fraudOverview?.counts.reviewed ?? 0) + (fraudOverview?.counts.dismissed ?? 0) + (fraudOverview?.counts.restored ?? 0)})`,
            ],
            ['all', `Barchasi (${fraudOverview?.counts.totalCases ?? 0})`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`px-3 py-1.5 rounded-xl text-[11px] font-semibold whitespace-nowrap cursor-pointer transition-colors ${
              filter === key
                ? 'bg-amber-500/25 text-amber-200 border border-amber-400/50'
                : 'bg-[#120C08] text-stone-400 border border-stone-800 hover:text-stone-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Cases List */}
      {loading && !fraudOverview ? (
        <div className="text-center text-xs text-stone-400 py-8">
          Anti-fraud holatlari yuklanmoqda...
        </div>
      ) : filteredCases.length === 0 ? (
        <div className="rounded-2xl p-5 bg-[#120C08] border border-stone-800/80 text-center space-y-1.5">
          <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto" />
          <div className="text-xs font-semibold text-white">
            Ushbu bo&apos;limda shubhali holatlar topilmadi
          </div>
          <p className="text-[11px] text-stone-400">
            Barcha hisoblar toza yoki tanlangan filtr bo&apos;yicha yozuvlar mavjud emas.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredCases.map((item) => {
            const riskBadge = RISK_BADGE[item.riskLevel];
            const reviewBadge = REVIEW_STATUS_BADGE[item.reviewStatus] ?? REVIEW_STATUS_BADGE.none;
            const isExpanded = expandedUserId === item.userId;
            const isBusy = busyUserId === item.userId;

            return (
              <div
                key={item.userId}
                className={`rounded-[18px] p-3.5 space-y-2.5 border ${
                  item.rewardRestriction?.active
                    ? 'bg-[#1A0D0E] border-rose-500/50'
                    : item.riskLevel === 'high'
                      ? 'bg-[#1B0F0A] border-rose-500/40'
                      : item.riskLevel === 'medium'
                        ? 'bg-[#181008] border-amber-500/45'
                        : 'bg-[#120C08] border-stone-800'
                }`}
              >
                {/* Top row: Identity + Badges */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-sm font-bold text-white truncate">
                        {item.displayName}
                      </span>
                      {item.username && (
                        <span className="text-[11px] text-stone-400">@{item.username}</span>
                      )}
                    </div>
                    <div className="text-[10.5px] text-stone-400 mt-0.5 tabular-nums break-all">
                      ID: {item.userId} · TG: {item.telegramId ?? "Yo'q"} (
                      <span className={item.isTelegramVerified ? 'text-emerald-400' : 'text-amber-300'}>
                        {item.isTelegramVerified ? 'Tasdiqlangan' : 'Tasdiqlanmagan'}
                      </span>
                      )
                    </div>
                  </div>

                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <span
                      className={`px-2 py-0.5 rounded-lg text-[10.5px] font-bold border tabular-nums ${riskBadge.cls}`}
                    >
                      {riskBadge.label} · {item.riskScore}/100
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-lg text-[10px] font-semibold border ${reviewBadge.cls}`}
                    >
                      {reviewBadge.label}
                    </span>
                  </div>
                </div>

                {/* Detection & Review Dates */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-stone-400 border-t border-stone-800/80 pt-2">
                  <span className="flex items-center gap-1">
                    <Clock className="w-3 h-3 text-amber-400" />
                    Aniqlangan: {formatDateTime(item.detectedAt)}
                  </span>
                  {item.reviewedAt && (
                    <span>Ko&apos;rilgan: {formatDateTime(item.reviewedAt)}</span>
                  )}
                </div>

                {/* Activity Summary */}
                <div className="grid grid-cols-4 gap-1.5 rounded-xl p-2 bg-black/45 border border-stone-800/80 text-center tabular-nums">
                  <div>
                    <div className="text-[9.5px] text-stone-400">Balans</div>
                    <div className="text-[11px] font-bold text-amber-300">
                      {formatUzNumber(item.activitySummary.balance)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[9.5px] text-stone-400">Bosish</div>
                    <div className="text-[11px] font-bold text-white">
                      {formatUzNumber(item.activitySummary.totalTaps)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[9.5px] text-stone-400">Referal</div>
                    <div className="text-[11px] font-bold text-white">
                      {item.activitySummary.creditedReferrals}/{item.activitySummary.totalReferrals}
                    </div>
                  </div>
                  <div>
                    <div className="text-[9.5px] text-stone-400">Mukofotlar</div>
                    <div className="text-[11px] font-bold text-white">
                      {item.activitySummary.totalClaimsCount} ta
                    </div>
                  </div>
                </div>

                {/* Active Temporary Restriction Banner */}
                {item.rewardRestriction?.active && (
                  <div className="rounded-xl p-2.5 bg-rose-950/45 border border-rose-500/45 text-[11px] text-rose-200 space-y-0.5">
                    <div className="font-bold text-rose-300">
                      Vaqtincha mukofot cheklovi faol ({formatDateTime(item.rewardRestriction.restrictedUntil)} gacha)
                    </div>
                    <div>Sabab: {item.rewardRestriction.reason}</div>
                  </div>
                )}

                {/* Explainable Flag Reasons */}
                {item.flagReasons.length > 0 && (
                  <div className="space-y-1 bg-black/45 rounded-xl p-2.5 border border-amber-500/20">
                    {item.flagReasons.map((r, idx) => (
                      <div
                        key={`${item.userId}_r_${idx}`}
                        className="flex items-start justify-between gap-2 text-[11px] text-amber-200 leading-snug"
                      >
                        <div className="flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                          <span>{r.labelUz}</span>
                        </div>
                        <span className="text-[10px] text-amber-400/90 font-semibold shrink-0 tabular-nums">
                          +{r.points}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Expandable Signal History */}
                {item.signals.length > 0 && (
                  <div>
                    <button
                      type="button"
                      onClick={() => setExpandedUserId(isExpanded ? null : item.userId)}
                      className="text-[11px] font-semibold text-amber-300/90 flex items-center gap-1 cursor-pointer hover:text-amber-200"
                    >
                      {isExpanded ? (
                        <ChevronUp className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                      <span>Signallar tarixi ({item.signals.length} ta yozuv)</span>
                    </button>

                    {isExpanded && (
                      <div className="mt-2 space-y-1.5">
                        {item.signals.map((sig) => (
                          <div
                            key={sig.id}
                            className="rounded-xl p-2 bg-black/60 border border-stone-800 text-[10.5px] text-stone-300 space-y-0.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-amber-200">
                                {sig.signalCode} ({sig.occurrenceCount}x)
                              </span>
                              <span className="text-stone-400 tabular-nums">
                                {formatDateTime(sig.lastDetectedAt)}
                              </span>
                            </div>
                            <div className="text-stone-400">{sig.description}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Admin Decision Buttons */}
                <div className="grid grid-cols-2 gap-1.5 pt-1">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      void handleMarkReviewed(item);
                    }}
                    className="min-h-[36px] px-2 rounded-xl bg-sky-500/15 border border-sky-500/35 text-sky-200 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>Ko&apos;rib chiqildi</span>
                  </button>

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      void handleDismissFalsePositive(item);
                    }}
                    className="min-h-[36px] px-2 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <UserCheck className="w-3.5 h-3.5" />
                    <span>Soxta signal</span>
                  </button>

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      setModal({ type: 'restrict', item });
                      setRestrictReason('');
                      setRestrictHours(24);
                      setConfirmChecked(false);
                    }}
                    className="min-h-[36px] px-2 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-200 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <ShieldOff className="w-3.5 h-3.5" />
                    <span>Vaqtincha cheklash</span>
                  </button>

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      setModal({ type: 'restore', item });
                      setRestoreNote('');
                      setConfirmChecked(false);
                    }}
                    className="min-h-[36px] px-2 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-200 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Ruxsatni tiklash</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Explicit Confirmation Modal for Restrict / Restore */}
      {modal && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          onClick={() => setModal(null)}
        >
          <div
            className="w-full max-w-[380px] rounded-[24px] bg-[#120A07] border border-amber-500/50 p-5 space-y-4 shadow-[0_0_40px_rgba(245,158,11,0.2)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2.5 text-amber-400">
              {modal.type === 'restrict' ? (
                <ShieldOff className="w-5 h-5 text-rose-400 shrink-0" />
              ) : (
                <RotateCcw className="w-5 h-5 text-emerald-400 shrink-0" />
              )}
              <h4 className="font-display text-base font-bold text-white">
                {modal.type === 'restrict'
                  ? "Vaqtincha mukofot cheklovini qo'llash"
                  : 'Foydalanuvchi ruxsatini tiklash'}
              </h4>
            </div>

            <p className="text-xs text-stone-300 leading-relaxed">
              {modal.type === 'restrict'
                ? `${modal.item.displayName} (${modal.item.userId}) uchun kunlik mukofot, vazifa, homiy kanal va yangi referal mukofotlarini olish vaqtincha cheklanadi. Foydalanuvchining mavjud TapCoin balansi (${formatUzNumber(modal.item.activitySummary.balance)}) saqlanib qoladi.`
                : `${modal.item.displayName} (${modal.item.userId}) uchun vaqtinchalik mukofot cheklovi olib tashlanadi va barcha halol funksiyalar tiklanadi.`}
            </p>

            {modal.type === 'restrict' ? (
              <div className="space-y-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-stone-300">
                    Cheklov muddati
                  </label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {DURATION_OPTIONS.map((opt) => (
                      <button
                        key={opt.hours}
                        type="button"
                        onClick={() => setRestrictHours(opt.hours)}
                        className={`min-h-[36px] px-2.5 rounded-xl text-[11px] font-semibold border cursor-pointer ${
                          restrictHours === opt.hours
                            ? 'bg-amber-500/25 border-amber-400 text-amber-200'
                            : 'bg-black/50 border-stone-800 text-stone-400'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-stone-300">
                    Cheklash sababi (majburiy, foydalanuvchiga ko&apos;rinadi)
                  </label>
                  <textarea
                    value={restrictReason}
                    onChange={(e) => setRestrictReason(e.target.value)}
                    placeholder="Masalan: Avtokliker / shubhali referal faolligi tekshirilmoqda"
                    rows={2}
                    maxLength={240}
                    className="w-full px-3 py-2 rounded-xl bg-black/75 border border-stone-700 text-xs text-white focus:outline-none focus:border-amber-400 resize-none"
                  />
                </div>
              </div>
            ) : (
              <input
                type="text"
                value={restoreNote}
                onChange={(e) => setRestoreNote(e.target.value)}
                placeholder="Izoh (ixtiyoriy)"
                maxLength={140}
                className="w-full px-3 py-2 rounded-xl bg-black/75 border border-stone-700 text-xs text-white focus:outline-none focus:border-amber-400"
              />
            )}

            <label className="flex items-start gap-2.5 text-xs text-amber-200 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={confirmChecked}
                onChange={(e) => setConfirmChecked(e.target.checked)}
                className="mt-0.5 accent-amber-500"
              />
              <span>
                {modal.type === 'restrict'
                  ? "Ushbu vaqtinchalik cheklov va sabab audit jurnalida qayd etilishini tasdiqlayman"
                  : "Hisob ruxsatini to'liq tiklashni tasdiqlayman"}
              </span>
            </label>

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => {
                  setModal(null);
                  setConfirmChecked(false);
                }}
                className="min-h-[42px] rounded-xl bg-stone-800 text-stone-200 text-xs font-semibold cursor-pointer"
              >
                Bekor qilish
              </button>
              <button
                type="button"
                disabled={
                  !confirmChecked ||
                  busyUserId !== null ||
                  (modal.type === 'restrict' && restrictReason.trim().length < 3)
                }
                onClick={() => {
                  void handleConfirmModalSubmit();
                }}
                className={`min-h-[42px] rounded-xl text-xs font-bold cursor-pointer disabled:opacity-45 ${
                  modal.type === 'restrict'
                    ? 'bg-rose-500 text-white'
                    : 'bg-emerald-500 text-black'
                }`}
              >
                {busyUserId ? 'Bajarilmoqda...' : 'Tasdiqlash'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
