import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Edit3,
  Globe,
  History,
  Instagram,
  KeyRound,
  MessageSquare,
  PauseCircle,
  PlayCircle,
  Plus,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Star,
  UserPlus,
  Users,
  XCircle,
  Youtube,
  Zap,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import {
  AdminDynamicTask,
  AdminTaskClaimEntry,
  AdminTaskPayload,
  AdminTasksOverviewResponse,
  AdminTaskSubmissionEntry,
  approveAdminTaskSubmissionApi,
  archiveAdminTaskApi,
  createAdminTaskApi,
  DynamicTaskCategory,
  DynamicTaskType,
  DynamicTaskVerificationMethod,
  fetchAdminTaskClaims,
  fetchAdminTasks,
  fetchAdminTaskSubmissions,
  rejectAdminTaskSubmissionApi,
  reorderAdminTasksApi,
  restoreAdminTaskApi,
  toggleAdminTaskApi,
  updateAdminTaskApi,
} from '../services/api';
import { GoldCoinIcon } from './Icons';

interface AdminTasksSectionProps {
  adminToken: string;
  openCreateTrigger?: number;
  onNotify: (msg: string) => void;
  onTasksChanged: () => void;
}

type AdminTasksViewTab = 'tasks' | 'submissions' | 'claims';
type StatusFilter = 'all' | 'active' | 'inactive' | 'archived';
type CategoryFilter = 'all' | DynamicTaskCategory;
type SubmissionFilter = 'pending' | 'approved' | 'rejected' | 'all';

interface TaskFormState {
  title: string;
  description: string;
  taskType: DynamicTaskType;
  category: DynamicTaskCategory;
  rewardAmount: string;
  targetUrl: string;
  telegramTarget: string;
  verificationMethod: DynamicTaskVerificationMethod;
  targetTaps: string;
  targetReferrals: string;
  verificationCode: string;
  displayOrder: string;
  isActive: boolean;
}

const EMPTY_FORM: TaskFormState = {
  title: '',
  description: '',
  taskType: 'telegram_channel',
  category: 'ijtimoiy',
  rewardAmount: '1500',
  targetUrl: '',
  telegramTarget: '',
  verificationMethod: 'telegram_member',
  targetTaps: '100',
  targetReferrals: '3',
  verificationCode: '',
  displayOrder: '0',
  isActive: true,
};

const TAP_PRESETS = [50, 100, 250, 500, 1000] as const;

const TELEGRAM_TYPES = new Set<DynamicTaskType>([
  'telegram_channel',
  'telegram_group',
  'telegram_discussion',
]);

const URL_REQUIRED_TYPES = new Set<DynamicTaskType>([
  'youtube_subscribe',
  'youtube_like',
  'youtube_watch',
  'youtube',
  'instagram_follow',
  'instagram_like',
  'instagram_visit',
  'instagram',
  'tiktok_follow',
  'tiktok_like',
  'tiktok_watch',
  'website_visit',
]);

const TASK_TYPE_GROUPS: ReadonlyArray<{
  label: string;
  items: ReadonlyArray<{ value: DynamicTaskType; label: string }>;
}> = [
  {
    label: 'Telegram',
    items: [
      { value: 'telegram_channel', label: "Telegram kanaliga obuna bo'lish" },
      { value: 'telegram_group', label: "Telegram guruhga qo'shilish" },
      { value: 'telegram_discussion', label: "Telegram muhokama guruhiga qo'shilish" },
    ],
  },
  {
    label: 'YouTube',
    items: [
      { value: 'youtube_subscribe', label: "YouTube kanalga obuna bo'lish" },
      { value: 'youtube_like', label: 'YouTube videoga layk bosish' },
      { value: 'youtube_watch', label: "YouTube video ko'rish" },
    ],
  },
  {
    label: 'Instagram',
    items: [
      { value: 'instagram_follow', label: 'Instagram sahifasini kuzatish' },
      { value: 'instagram_like', label: 'Instagram postga layk bosish' },
      { value: 'instagram_visit', label: 'Instagram profiliga kirish' },
    ],
  },
  {
    label: 'TikTok',
    items: [
      { value: 'tiktok_follow', label: 'TikTok akkauntini kuzatish' },
      { value: 'tiktok_like', label: 'TikTok videoga layk bosish' },
      { value: 'tiktok_watch', label: "TikTok video ko'rish" },
    ],
  },
  {
    label: 'Boshqa vazifalar',
    items: [
      { value: 'website_visit', label: 'Saytga tashrif buyurish' },
      { value: 'invite_friends', label: "Do'stlarni taklif qilish" },
      { value: 'tap_milestone', label: 'Tap maqsadiga yetish (50–1000+)' },
      { value: 'custom', label: 'Maxsus vazifa (Admin)' },
    ],
  },
];

const TASK_TYPE_LABELS: Record<DynamicTaskType, string> = {
  telegram_channel: 'Telegram kanal obunasi',
  telegram_group: "Telegram guruhga qo'shilish",
  telegram_discussion: 'Telegram muhokama guruhi',
  youtube_subscribe: 'YouTube kanal obunasi',
  youtube_like: 'YouTube video layk',
  youtube_watch: "YouTube video ko'rish",
  youtube: 'YouTube obuna',
  instagram_follow: 'Instagram kuzatish',
  instagram_like: 'Instagram post layk',
  instagram_visit: 'Instagram profiliga kirish',
  instagram: 'Instagram kuzatish',
  tiktok_follow: 'TikTok kuzatish',
  tiktok_like: 'TikTok video layk',
  tiktok_watch: "TikTok video ko'rish",
  website_visit: 'Saytga tashrif',
  invite_friends: "Do'stlarni taklif qilish",
  tap_milestone: 'Tap maqsadi',
  custom: 'Maxsus vazifa',
};

const CATEGORY_LABELS: Record<DynamicTaskCategory, string> = {
  barchasi: 'Barchasi',
  ijtimoiy: 'Ijtimoiy',
  faollik: 'Faollik',
};

const VERIFICATION_LABELS: Record<DynamicTaskVerificationMethod, string> = {
  telegram_member: 'Telegram Bot (getChatMember)',
  tap_milestone: 'Server tap hisoblagichi',
  referral_milestone: 'Server referal hisoblagichi',
  manual_approval: "Admin qo'lda tasdiqlashi",
  verification_code: 'Maxfiy tasdiqlash kodi',
};

const TikTokGlyph: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
    <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64 2.93 2.93 0 0 1 .88.13V9.4a6.84 6.84 0 0 0-1-.05A6.33 6.33 0 0 0 5 20.1a6.34 6.34 0 0 0 10.86-4.43v-7a8.16 8.16 0 0 0 4.77 1.52v-3.4a4.85 4.85 0 0 1-1-.1z" />
  </svg>
);

function formatShortDate(iso: string): string {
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
}

export const AdminTasksSection: React.FC<AdminTasksSectionProps> = ({
  adminToken,
  openCreateTrigger = 0,
  onNotify,
  onTasksChanged,
}) => {
  const [viewTab, setViewTab] = useState<AdminTasksViewTab>('tasks');
  const [data, setData] = useState<AdminTasksOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  // Task list filters
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  // Create / edit form
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<TaskFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [pendingArchive, setPendingArchive] = useState<AdminDynamicTask | null>(null);

  // Manual approval submissions
  const [submissions, setSubmissions] = useState<AdminTaskSubmissionEntry[]>([]);
  const [submissionsLoading, setSubmissionsLoading] = useState(false);
  const [submissionFilter, setSubmissionFilter] = useState<SubmissionFilter>('pending');
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});

  // Claims viewer
  const [claims, setClaims] = useState<AdminTaskClaimEntry[]>([]);
  const [claimsLoading, setClaimsLoading] = useState(false);
  const [claimsTaskFilter, setClaimsTaskFilter] = useState<string>('');

  const formRef = useRef<HTMLFormElement | null>(null);
  const handledTriggerRef = useRef(0);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchAdminTasks(adminToken);
      setData(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Vazifalarni yuklashda xatolik");
    } finally {
      setLoading(false);
    }
  }, [adminToken, onNotify]);

  const loadSubmissions = useCallback(
    async (status: SubmissionFilter) => {
      setSubmissionsLoading(true);
      try {
        const res = await fetchAdminTaskSubmissions(adminToken, status);
        setSubmissions(res.submissions);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Tasdiqlash so'rovlarini yuklashda xatolik");
      } finally {
        setSubmissionsLoading(false);
      }
    },
    [adminToken, onNotify],
  );

  const loadClaims = useCallback(
    async (taskId?: string) => {
      setClaimsLoading(true);
      try {
        const res = await fetchAdminTaskClaims(adminToken, taskId || undefined);
        setClaims(res.claims);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Vazifa tarixini yuklashda xatolik');
      } finally {
        setClaimsLoading(false);
      }
    },
    [adminToken, onNotify],
  );

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (viewTab === 'submissions') {
      loadSubmissions(submissionFilter);
    }
  }, [viewTab, submissionFilter, loadSubmissions]);

  useEffect(() => {
    if (viewTab === 'claims') {
      loadClaims(claimsTaskFilter);
    }
  }, [viewTab, claimsTaskFilter, loadClaims]);

  const openCreateForm = useCallback(() => {
    const nextOrder =
      (data?.tasks.filter((t) => !t.isArchived).reduce((m, t) => Math.max(m, t.displayOrder), 0) ??
        0) + 1;
    setViewTab('tasks');
    setEditingId(null);
    setForm({
      ...EMPTY_FORM,
      displayOrder: String(nextOrder),
    });
    setFormError(null);
    setShowForm(true);
    window.requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }, [data?.tasks]);

  useEffect(() => {
    if (openCreateTrigger > 0 && openCreateTrigger !== handledTriggerRef.current) {
      handledTriggerRef.current = openCreateTrigger;
      openCreateForm();
    }
  }, [openCreateTrigger, openCreateForm]);

  const openEditForm = (task: AdminDynamicTask) => {
    setViewTab('tasks');
    setEditingId(task.id);
    setForm({
      title: task.title,
      description: task.description,
      taskType: task.taskType,
      category: task.category,
      rewardAmount: String(task.rewardAmount),
      targetUrl: task.targetUrl ?? '',
      telegramTarget: task.telegramTarget ?? '',
      verificationMethod: task.verificationMethod,
      targetTaps: task.targetTaps ? String(task.targetTaps) : '100',
      targetReferrals: task.targetReferrals ? String(task.targetReferrals) : '3',
      verificationCode: task.verificationCode ?? '',
      displayOrder: String(task.displayOrder),
      isActive: task.isActive,
    });
    setFormError(null);
    setShowForm(true);
    window.requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  };

  const handleTaskTypeChange = (nextType: DynamicTaskType) => {
    const defaultVerification: DynamicTaskVerificationMethod = TELEGRAM_TYPES.has(nextType)
      ? 'telegram_member'
      : nextType === 'tap_milestone'
        ? 'tap_milestone'
        : nextType === 'invite_friends'
          ? 'referral_milestone'
          : form.verificationMethod === 'verification_code'
            ? 'verification_code'
            : 'manual_approval';

    const defaultCategory: DynamicTaskCategory =
      nextType === 'tap_milestone' || nextType === 'invite_friends' ? 'faollik' : 'ijtimoiy';

    setForm((prev) => ({
      ...prev,
      taskType: nextType,
      category: defaultCategory,
      verificationMethod: defaultVerification,
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFormError(null);

    const parsedReward = Number(form.rewardAmount);
    if (!Number.isInteger(parsedReward) || parsedReward < 1) {
      setFormError("Mukofot kamida 1 TapCoin (butun son) bo'lishi kerak");
      return;
    }

    const parsedOrder = Number(form.displayOrder || '0');
    if (!Number.isInteger(parsedOrder) || parsedOrder < 0) {
      setFormError("Tartib raqami 0 yoki undan katta butun son bo'lishi kerak");
      return;
    }

    const isTelegram = TELEGRAM_TYPES.has(form.taskType);
    const isTap = form.taskType === 'tap_milestone';
    const isInvite = form.taskType === 'invite_friends';

    const parsedTargetTaps = isTap ? Number(form.targetTaps) : null;
    if (isTap && (!Number.isInteger(parsedTargetTaps) || (parsedTargetTaps ?? 0) < 1)) {
      setFormError("Tap maqsadi 1 dan katta butun son bo'lishi kerak");
      return;
    }

    const parsedTargetReferrals = isInvite ? Number(form.targetReferrals) : null;
    if (
      isInvite &&
      (!Number.isInteger(parsedTargetReferrals) || (parsedTargetReferrals ?? 0) < 1)
    ) {
      setFormError("Do'stlar soni 1 dan katta butun son bo'lishi kerak");
      return;
    }

    const needsCode =
      !isTelegram && !isTap && !isInvite && form.verificationMethod === 'verification_code';
    if (needsCode && form.verificationCode.trim().length < 3) {
      setFormError("Maxfiy tasdiqlash kodi kamida 3 ta belgidan iborat bo'lishi shart");
      return;
    }

    setBusy(true);
    try {
      const payload: AdminTaskPayload = {
        title: form.title.trim(),
        description: form.description.trim(),
        taskType: form.taskType,
        category: form.category,
        rewardAmount: parsedReward,
        targetUrl: isTap || isInvite ? null : form.targetUrl.trim() || null,
        telegramTarget: isTelegram ? form.telegramTarget.trim() || null : null,
        verificationMethod: isTelegram
          ? 'telegram_member'
          : isTap
            ? 'tap_milestone'
            : isInvite
              ? 'referral_milestone'
              : form.verificationMethod,
        targetTaps: parsedTargetTaps,
        targetReferrals: parsedTargetReferrals,
        verificationCode: needsCode ? form.verificationCode.trim() : null,
        displayOrder: parsedOrder,
        isActive: form.isActive,
      };

      if (editingId) {
        await updateAdminTaskApi(adminToken, editingId, payload);
        onNotify('Vazifa muvaffaqiyatli yangilandi');
      } else {
        await createAdminTaskApi(adminToken, payload);
        onNotify("Yangi vazifa qo'shildi");
      }

      setShowForm(false);
      setEditingId(null);
      setForm(EMPTY_FORM);
      await loadData();
      onTasksChanged();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Saqlashda xatolik');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleActive = async (task: AdminDynamicTask) => {
    if (busy || task.isArchived) return;
    setBusy(true);
    try {
      await toggleAdminTaskApi(adminToken, task.id, !task.isActive);
      onNotify(!task.isActive ? 'Vazifa faollashtirildi' : "Vazifa vaqtincha to'xtatildi");
      await loadData();
      onTasksChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Holatni o'zgartirishda xatolik");
    } finally {
      setBusy(false);
    }
  };

  const handleArchiveConfirmed = async () => {
    if (!pendingArchive || busy) return;
    setBusy(true);
    try {
      await archiveAdminTaskApi(adminToken, pendingArchive.id);
      onNotify(`"${pendingArchive.title}" arxivlandi (tarix saqlab qolindi)`);
      setPendingArchive(null);
      await loadData();
      onTasksChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Arxivlashda xatolik');
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async (task: AdminDynamicTask) => {
    if (busy) return;
    setBusy(true);
    try {
      await restoreAdminTaskApi(adminToken, task.id);
      onNotify(`"${task.title}" arxivdan tiklandi`);
      await loadData();
      onTasksChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Tiklashda xatolik');
    } finally {
      setBusy(false);
    }
  };

  const nonArchivedTasks = useMemo(
    () => (data?.tasks ?? []).filter((t) => !t.isArchived),
    [data?.tasks],
  );

  const handleMoveOrder = async (taskId: string, direction: -1 | 1) => {
    if (busy) return;
    const ids = nonArchivedTasks.map((t) => t.id);
    const idx = ids.indexOf(taskId);
    const targetIdx = idx + direction;
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return;

    const reordered = [...ids];
    const [moved] = reordered.splice(idx, 1);
    reordered.splice(targetIdx, 0, moved);

    setBusy(true);
    try {
      await reorderAdminTasksApi(adminToken, reordered);
      onNotify('Vazifalar tartibi yangilandi');
      await loadData();
      onTasksChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Tartibni saqlashda xatolik');
    } finally {
      setBusy(false);
    }
  };

  const handleApproveSubmission = async (sub: AdminTaskSubmissionEntry) => {
    if (busy) return;
    setBusy(true);
    try {
      const note = reviewNotes[sub.id]?.trim() || undefined;
      const res = await approveAdminTaskSubmissionApi(adminToken, sub.id, note);
      onNotify(
        `Tasdiqlandi! ${sub.firstName} hisobiga +${formatUzNumber(res.rewardAmount)} TapCoin qo'shildi.`,
      );
      await Promise.all([loadData(), loadSubmissions(submissionFilter)]);
      onTasksChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Tasdiqlashda xatolik");
    } finally {
      setBusy(false);
    }
  };

  const handleRejectSubmission = async (sub: AdminTaskSubmissionEntry) => {
    if (busy) return;
    setBusy(true);
    try {
      const note = reviewNotes[sub.id]?.trim() || undefined;
      await rejectAdminTaskSubmissionApi(adminToken, sub.id, note);
      onNotify(`${sub.firstName} so'rovi rad etildi`);
      await Promise.all([loadData(), loadSubmissions(submissionFilter)]);
      onTasksChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Rad etishda xatolik');
    } finally {
      setBusy(false);
    }
  };

  const openTaskClaims = (taskId: string) => {
    setClaimsTaskFilter(taskId);
    setViewTab('claims');
  };

  const renderTaskIcon = (type: DynamicTaskType) => {
    const cls = 'w-4 h-4 text-amber-400';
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

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return (data?.tasks ?? []).filter((t) => {
      if (statusFilter === 'active' && !(t.isActive && !t.isArchived)) return false;
      if (statusFilter === 'inactive' && !(!t.isActive && !t.isArchived)) return false;
      if (statusFilter === 'archived' && !t.isArchived) return false;
      if (categoryFilter !== 'all' && t.category !== categoryFilter) return false;
      if (q) {
        const hay = [
          t.title,
          t.description,
          TASK_TYPE_LABELS[t.taskType] ?? t.taskType,
          t.telegramTarget ?? '',
          t.targetUrl ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data?.tasks, statusFilter, categoryFilter, searchQuery]);

  const isTelegramForm = TELEGRAM_TYPES.has(form.taskType);
  const isTapForm = form.taskType === 'tap_milestone';
  const isInviteForm = form.taskType === 'invite_friends';
  const isExternalOrCustomForm = !isTelegramForm && !isTapForm && !isInviteForm;
  const pendingSubCount = data?.summary.pendingSubmissions ?? 0;

  return (
    <div className="space-y-3.5">
      {/* Header + Add CTA */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <ClipboardCheck className="w-4 h-4 text-amber-400 shrink-0" />
          <h4 className="font-display text-sm font-bold text-white truncate">
            Vazifalar boshqaruvi
          </h4>
        </div>
        <button
          type="button"
          onClick={openCreateForm}
          className="min-h-[42px] px-3.5 rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-xs flex items-center gap-1.5 cursor-pointer active:scale-95 transition-transform whitespace-nowrap shrink-0"
        >
          <Plus className="w-4 h-4" />
          Yangi vazifa
        </button>
      </div>

      {/* Summary Metrics */}
      <div className="grid grid-cols-4 gap-2">
        <div className="rounded-2xl p-2.5 bg-emerald-950/25 border border-emerald-500/25 text-center">
          <div className="text-[10px] text-emerald-300">Faol</div>
          <div className="font-display text-base font-bold text-emerald-300 tabular-nums">
            {data?.summary.activeTasks ?? 0}
          </div>
        </div>
        <div className="rounded-2xl p-2.5 bg-amber-950/30 border border-amber-500/30 text-center">
          <div className="text-[10px] text-amber-300">Kutilmoqda</div>
          <div className="font-display text-base font-bold text-amber-300 tabular-nums">
            {pendingSubCount}
          </div>
        </div>
        <div className="rounded-2xl p-2.5 bg-[#130C08] border border-amber-500/25 text-center">
          <div className="text-[10px] text-stone-400">Bajarildi</div>
          <div className="font-display text-base font-bold text-amber-400 tabular-nums">
            {data?.summary.totalCompletions ?? 0}
          </div>
        </div>
        <div className="rounded-2xl p-2.5 bg-[#130C08] border border-stone-800 text-center">
          <div className="text-[10px] text-stone-400">Tarqatildi</div>
          <div className="font-display text-[13px] font-bold text-stone-200 tabular-nums leading-6 truncate">
            {formatUzNumber(data?.summary.totalDistributed ?? 0)}
          </div>
        </div>
      </div>

      {/* Sub-navigation: Tasks | Manual Approval Queue | Claims History */}
      <div className="grid grid-cols-3 gap-1 p-1 rounded-2xl bg-[#120C08] border border-amber-500/25">
        <button
          type="button"
          onClick={() => setViewTab('tasks')}
          className={`min-h-[40px] px-2 rounded-xl text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
            viewTab === 'tasks'
              ? 'bg-gradient-to-r from-amber-500/30 to-orange-500/25 text-amber-200 border border-amber-400/50'
              : 'text-stone-400 hover:text-stone-200'
          }`}
        >
          Vazifalar ({data?.summary.totalTasks ?? 0})
        </button>
        <button
          type="button"
          onClick={() => setViewTab('submissions')}
          className={`min-h-[40px] px-2 rounded-xl text-[11px] font-bold transition-colors cursor-pointer flex items-center justify-center gap-1 whitespace-nowrap ${
            viewTab === 'submissions'
              ? 'bg-gradient-to-r from-amber-500/30 to-orange-500/25 text-amber-200 border border-amber-400/50'
              : 'text-stone-400 hover:text-stone-200'
          }`}
        >
          <span>So&apos;rovlar</span>
          {pendingSubCount > 0 && (
            <span className="px-1.5 py-0.5 rounded-md bg-amber-500 text-black text-[10px] font-extrabold leading-none tabular-nums">
              {pendingSubCount}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => {
            setClaimsTaskFilter('');
            setViewTab('claims');
          }}
          className={`min-h-[40px] px-2 rounded-xl text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
            viewTab === 'claims'
              ? 'bg-gradient-to-r from-amber-500/30 to-orange-500/25 text-amber-200 border border-amber-400/50'
              : 'text-stone-400 hover:text-stone-200'
          }`}
        >
          Olinganlar
        </button>
      </div>

      {/* VIEW 1: TASKS MANAGER */}
      {viewTab === 'tasks' && (
        <>
          {/* Create / Edit Task Form */}
          {showForm && (
            <form
              ref={formRef}
              onSubmit={handleSubmit}
              className="rounded-[20px] p-4 bg-[#140D08] border border-amber-500/45 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h5 className="font-display text-sm font-bold text-white">
                  {editingId ? 'Vazifani tahrirlash' : "Yangi vazifa qo'shish"}
                </h5>
                <button
                  type="button"
                  onClick={() => {
                    setShowForm(false);
                    setEditingId(null);
                    setFormError(null);
                  }}
                  className="text-xs text-stone-400 hover:text-white cursor-pointer px-2 py-1"
                >
                  Bekor qilish
                </button>
              </div>

              {editingId && (
                <div className="rounded-xl px-3 py-2 bg-amber-950/30 border border-amber-500/30 text-[11px] text-amber-200 leading-snug">
                  Mukofotni o&apos;zgartirish faqat keyingi bajarishlarga ta&apos;sir qiladi. Avval
                  berilgan TapCoin balanslari va tarix o&apos;zgarmaydi.
                </div>
              )}

              {formError && (
                <div className="rounded-xl px-3 py-2 bg-rose-950/45 border border-rose-500/45 text-xs text-rose-200">
                  {formError}
                </div>
              )}

              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-stone-300">Vazifa nomi *</label>
                <input
                  type="text"
                  required
                  maxLength={100}
                  value={form.title}
                  onChange={(e) => setForm((p) => ({ ...p, title: e.target.value }))}
                  placeholder="Masalan: TapUz rasmiy kanaliga obuna bo'ling"
                  className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-stone-300">
                  Tavsif va ko&apos;rsatmalar
                </label>
                <textarea
                  rows={2}
                  maxLength={320}
                  value={form.description}
                  onChange={(e) => setForm((p) => ({ ...p, description: e.target.value }))}
                  placeholder="Foydalanuvchi nima qilishi kerakligini yozing (ixtiyoriy)"
                  className="w-full p-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400 resize-none"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-stone-300">Vazifa turi *</label>
                <select
                  value={form.taskType}
                  onChange={(e) => handleTaskTypeChange(e.target.value as DynamicTaskType)}
                  className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-xs text-white focus:outline-none focus:border-amber-400"
                >
                  {TASK_TYPE_GROUPS.map((group) => (
                    <optgroup key={group.label} label={group.label}>
                      {group.items.map((item) => (
                        <option key={item.value} value={item.value}>
                          {item.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                  {form.taskType === 'youtube' && (
                    <option value="youtube">YouTube (eski tur)</option>
                  )}
                  {form.taskType === 'instagram' && (
                    <option value="instagram">Instagram (eski tur)</option>
                  )}
                </select>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-stone-300">Kategoriya *</label>
                  <select
                    value={form.category}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, category: e.target.value as DynamicTaskCategory }))
                    }
                    className="w-full min-h-[44px] px-2 rounded-xl bg-[#0B0705] border border-amber-500/30 text-xs text-white focus:outline-none focus:border-amber-400"
                  >
                    <option value="ijtimoiy">Ijtimoiy</option>
                    <option value="faollik">Faollik</option>
                    <option value="barchasi">Barchasi</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-stone-300">Mukofot *</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={1000000}
                    value={form.rewardAmount}
                    onChange={(e) => setForm((p) => ({ ...p, rewardAmount: e.target.value }))}
                    className="w-full min-h-[44px] px-2.5 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white tabular-nums focus:outline-none focus:border-amber-400"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-stone-300">Tartib</label>
                  <input
                    type="number"
                    min={0}
                    max={9999}
                    value={form.displayOrder}
                    onChange={(e) => setForm((p) => ({ ...p, displayOrder: e.target.value }))}
                    className="w-full min-h-[44px] px-2.5 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white tabular-nums focus:outline-none focus:border-amber-400"
                  />
                </div>
              </div>

              {/* Telegram configuration */}
              {isTelegramForm && (
                <div className="space-y-2.5 rounded-2xl p-3 bg-[#0D0906] border border-amber-500/25">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
                    <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                    <span>Tekshiruv: Rasmiy Telegram Bot (getChatMember)</span>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-stone-300">
                      Telegram @username yoki Chat ID (-100...) *
                    </label>
                    <input
                      type="text"
                      required
                      value={form.telegramTarget}
                      onChange={(e) => setForm((p) => ({ ...p, telegramTarget: e.target.value }))}
                      placeholder="@TapUzOfficial yoki -1001234567890"
                      className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-stone-300">
                      Taklif havolasi (https://t.me/...)
                    </label>
                    <input
                      type="url"
                      value={form.targetUrl}
                      onChange={(e) => setForm((p) => ({ ...p, targetUrl: e.target.value }))}
                      placeholder="https://t.me/TapUzOfficial (ochiq kanalda avtomatik)"
                      className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                    />
                  </div>
                  <p className="text-[10.5px] text-stone-400 leading-snug">
                    Bot ushbu kanal/guruhda administrator bo&apos;lishi shart — faqat real a&apos;zolik
                    serverda tasdiqlanganda mukofot beriladi.
                  </p>
                </div>
              )}

              {/* Tap Milestone configuration with quick presets */}
              {isTapForm && (
                <div className="space-y-2.5 rounded-2xl p-3 bg-[#0D0906] border border-amber-500/25">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
                    <Zap className="w-3.5 h-3.5 shrink-0" />
                    <span>Tekshiruv: Serverdagi real taplar hisoblagichi</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {TAP_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() =>
                          setForm((p) => ({
                            ...p,
                            targetTaps: String(preset),
                            title: p.title.trim() ? p.title : `${preset} marta tanga bosing`,
                          }))
                        }
                        className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold tabular-nums cursor-pointer border transition-colors ${
                          form.targetTaps === String(preset)
                            ? 'bg-amber-500 text-black border-amber-400'
                            : 'bg-[#140E0A] text-amber-300 border-amber-500/30 hover:border-amber-400'
                        }`}
                      >
                        {preset} tap
                      </button>
                    ))}
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-stone-300">
                      Talab qilinadigan taplar soni *
                    </label>
                    <input
                      type="number"
                      required
                      min={1}
                      max={10000000}
                      value={form.targetTaps}
                      onChange={(e) => setForm((p) => ({ ...p, targetTaps: e.target.value }))}
                      placeholder="50, 100, 250, 500, 1000..."
                      className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white tabular-nums focus:outline-none focus:border-amber-400"
                    />
                  </div>
                </div>
              )}

              {/* Invite Friends configuration */}
              {isInviteForm && (
                <div className="space-y-2 rounded-2xl p-3 bg-[#0D0906] border border-amber-500/25">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
                    <UserPlus className="w-3.5 h-3.5 shrink-0" />
                    <span>Tekshiruv: PostgreSQL tasdiqlangan referallar soni</span>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-stone-300">
                      Talab qilinadigan do&apos;stlar soni *
                    </label>
                    <input
                      type="number"
                      required
                      min={1}
                      max={100000}
                      value={form.targetReferrals}
                      onChange={(e) => setForm((p) => ({ ...p, targetReferrals: e.target.value }))}
                      placeholder="1, 3, 5, 10..."
                      className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white tabular-nums focus:outline-none focus:border-amber-400"
                    />
                  </div>
                </div>
              )}

              {/* YouTube / Instagram / TikTok / Website / Custom configuration */}
              {isExternalOrCustomForm && (
                <div className="space-y-2.5 rounded-2xl p-3 bg-[#0D0906] border border-amber-500/25">
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-stone-300">
                      Manzil havolasi (https://...){' '}
                      {URL_REQUIRED_TYPES.has(form.taskType) ? '*' : '(ixtiyoriy)'}
                    </label>
                    <input
                      type="url"
                      required={URL_REQUIRED_TYPES.has(form.taskType)}
                      value={form.targetUrl}
                      onChange={(e) => setForm((p) => ({ ...p, targetUrl: e.target.value }))}
                      placeholder="https://youtube.com/... | instagram.com/... | tiktok.com/..."
                      className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-stone-300">
                      Tekshirish usuli *
                    </label>
                    <select
                      value={
                        form.verificationMethod === 'verification_code'
                          ? 'verification_code'
                          : 'manual_approval'
                      }
                      onChange={(e) =>
                        setForm((p) => ({
                          ...p,
                          verificationMethod: e.target.value as DynamicTaskVerificationMethod,
                        }))
                      }
                      className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-xs text-white focus:outline-none focus:border-amber-400"
                    >
                      <option value="manual_approval">
                        Admin qo&apos;lda tasdiqlashi (Tavsiya etiladi)
                      </option>
                      <option value="verification_code">
                        Maxfiy kod orqali tekshirish (video/post/sayt ichidagi kod)
                      </option>
                    </select>
                  </div>

                  {form.verificationMethod === 'verification_code' ? (
                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold text-amber-300 flex items-center gap-1">
                        <KeyRound className="w-3.5 h-3.5" />
                        Maxfiy tasdiqlash kodi (3–64 belgi) *
                      </label>
                      <input
                        type="text"
                        required
                        minLength={3}
                        maxLength={64}
                        value={form.verificationCode}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, verificationCode: e.target.value }))
                        }
                        placeholder="Masalan: TAPUZ2026"
                        className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/40 text-sm text-amber-200 font-mono placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                      />
                      <p className="text-[10.5px] text-stone-400 leading-snug">
                        Kod hech qachon foydalanuvchi brauzeriga yuborilmaydi va faqat serverda
                        tekshiriladi.
                      </p>
                    </div>
                  ) : (
                    <p className="text-[10.5px] text-stone-400 leading-snug">
                      Havolani bosish avtomatik mukofot bermaydi. Foydalanuvchi tasdiqlash so&apos;rovi
                      yuboradi, siz &quot;So&apos;rovlar&quot; bo&apos;limida tekshirib tasdiqlaysiz.
                    </p>
                  )}
                </div>
              )}

              <label className="flex items-center gap-2.5 min-h-[44px] px-3 rounded-xl bg-[#0D0906] border border-stone-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(e) => setForm((p) => ({ ...p, isActive: e.target.checked }))}
                  className="w-4 h-4 accent-amber-500"
                />
                <span className="text-xs font-medium text-stone-200">
                  Faol holatda saqlash (Vazifalar bo&apos;limida darhol ko&apos;rinadi)
                </span>
              </label>

              <button
                type="submit"
                disabled={busy}
                className="w-full min-h-[46px] rounded-2xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-sm cursor-pointer active:scale-[0.98] transition-transform disabled:opacity-55"
              >
                {busy
                  ? 'Saqlanmoqda...'
                  : editingId
                    ? "O'zgarishlarni saqlash"
                    : 'Vazifani yaratish'}
              </button>
            </form>
          )}

          {/* Archive Confirmation Modal Inline */}
          {pendingArchive && (
            <div className="rounded-[18px] p-3.5 bg-amber-950/35 border border-amber-500/50 space-y-2.5">
              <div className="text-xs font-bold text-amber-200">
                &quot;{pendingArchive.title}&quot; vazifasini arxivlaysizmi?
              </div>
              <p className="text-[11.5px] text-stone-300 leading-snug">
                Vazifa foydalanuvchilar ro&apos;yxatidan yashiriladi, lekin uning barcha{' '}
                <strong className="text-white tabular-nums">{pendingArchive.completedCount}</strong>{' '}
                ta bajarilish tarixi va foydalanuvchi balanslari to&apos;liq saqlanib qoladi.
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setPendingArchive(null)}
                  className="min-h-[42px] rounded-xl bg-[#140D08] border border-stone-700 text-stone-300 text-xs font-semibold cursor-pointer"
                >
                  Bekor qilish
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleArchiveConfirmed}
                  className="min-h-[42px] rounded-xl bg-amber-500 text-black text-xs font-bold cursor-pointer disabled:opacity-55"
                >
                  Arxivlash
                </button>
              </div>
            </div>
          )}

          {/* Search & Category Filter */}
          <div className="space-y-2">
            <div className="relative">
              <Search className="w-4 h-4 text-stone-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Vazifa nomi, turi yoki havola bo'yicha qidirish..."
                className="w-full min-h-[42px] pl-9 pr-3 rounded-xl bg-[#120C08] border border-amber-500/25 text-xs text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
              />
            </div>

            <div className="grid grid-cols-4 gap-1 p-1 rounded-2xl bg-[#120C08] border border-amber-500/20">
              {(
                [
                  ['all', 'Barcha holat'],
                  ['active', 'Faol'],
                  ['inactive', 'Nofaol'],
                  ['archived', 'Arxiv'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setStatusFilter(key)}
                  className={`min-h-[36px] py-1 px-1 text-[10.5px] font-semibold rounded-xl cursor-pointer transition-colors whitespace-nowrap ${
                    statusFilter === key
                      ? 'bg-amber-500/25 text-amber-200 border border-amber-400/50'
                      : 'text-stone-400 hover:text-stone-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-4 gap-1">
              {(
                [
                  ['all', 'Barcha tur'],
                  ['ijtimoiy', 'Ijtimoiy'],
                  ['faollik', 'Faollik'],
                  ['barchasi', 'Umumiy'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setCategoryFilter(key)}
                  className={`min-h-[34px] px-1.5 rounded-xl text-[10.5px] font-semibold border cursor-pointer transition-colors whitespace-nowrap ${
                    categoryFilter === key
                      ? 'bg-amber-500/15 border-amber-400/45 text-amber-200'
                      : 'bg-[#100A06] border-stone-800/80 text-stone-400 hover:text-stone-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Tasks List */}
          {loading && !data ? (
            <div className="rounded-[18px] p-5 bg-[#120C08] border border-stone-800 text-center text-xs text-stone-400">
              Vazifalar yuklanmoqda...
            </div>
          ) : filteredTasks.length === 0 ? (
            <div className="rounded-[18px] p-5 bg-[#120C08] border border-stone-800 text-center text-xs text-stone-400">
              Ushbu qidiruv yoki filtr bo&apos;yicha vazifalar topilmadi.
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredTasks.map((task) => {
                const orderIndex = nonArchivedTasks.findIndex((t) => t.id === task.id);
                const canMoveUp = !task.isArchived && orderIndex > 0;
                const canMoveDown =
                  !task.isArchived && orderIndex >= 0 && orderIndex < nonArchivedTasks.length - 1;

                const statusText = task.isArchived
                  ? 'Arxivlangan'
                  : task.isActive
                    ? 'Faol'
                    : 'Nofaol';
                const statusColor = task.isArchived
                  ? 'text-stone-400'
                  : task.isActive
                    ? 'text-emerald-400'
                    : 'text-amber-300';

                return (
                  <div
                    key={task.id}
                    className="rounded-[18px] p-3.5 bg-[#120C08] border border-amber-500/25 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <div className="w-10 h-10 rounded-xl bg-amber-500/12 border border-amber-500/30 flex items-center justify-center shrink-0 mt-0.5">
                          {renderTaskIcon(task.taskType)}
                        </div>
                        <div className="min-w-0">
                          <div className="text-[13.5px] font-semibold text-white leading-snug">
                            {task.title}
                          </div>
                          {task.description && (
                            <p className="text-[11.5px] text-stone-400 mt-0.5 leading-snug">
                              {task.description}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-stone-400 mt-1.5 tabular-nums">
                            <span className={`font-semibold ${statusColor}`}>{statusText}</span>
                            <span aria-hidden="true">·</span>
                            <span>{TASK_TYPE_LABELS[task.taskType] ?? task.taskType}</span>
                            <span aria-hidden="true">·</span>
                            <span>{CATEGORY_LABELS[task.category] ?? task.category}</span>
                            <span aria-hidden="true">·</span>
                            <span>#{task.displayOrder}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-stone-400 mt-1 tabular-nums">
                            <span className="inline-flex items-center gap-1 text-amber-400 font-bold">
                              <GoldCoinIcon size={13} />+{formatUzNumber(task.rewardAmount)}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {VERIFICATION_LABELS[task.verificationMethod] ??
                                task.verificationMethod}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-stone-400 mt-1 tabular-nums">
                            <span className="text-emerald-400 font-semibold">
                              {task.completedCount} ta bajarilgan
                            </span>
                            {task.pendingCount > 0 && (
                              <span className="text-amber-300 font-semibold">
                                · {task.pendingCount} ta tasdiq kutmoqda
                              </span>
                            )}
                            {task.totalDistributed > 0 && (
                              <span>· {formatUzNumber(task.totalDistributed)} berilgan</span>
                            )}
                          </div>
                          {(task.telegramTarget ||
                            task.targetTaps ||
                            task.targetReferrals ||
                            task.targetUrl ||
                            task.verificationCode) && (
                            <div className="text-[10.5px] text-stone-500 mt-1 truncate font-mono">
                              {task.telegramTarget
                                ? task.telegramTarget
                                : task.targetTaps
                                  ? `${formatUzNumber(task.targetTaps)} tap maqsadi`
                                  : task.targetReferrals
                                    ? `${task.targetReferrals} ta do'st maqsadi`
                                    : task.verificationCode
                                      ? `Kod: ${task.verificationCode}${task.targetUrl ? ` · ${task.targetUrl}` : ''}`
                                      : task.targetUrl}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Quick Up/Down Display Order Controls */}
                      {!task.isArchived && (
                        <div className="flex flex-col gap-1 shrink-0">
                          <button
                            type="button"
                            disabled={!canMoveUp || busy}
                            onClick={() => handleMoveOrder(task.id, -1)}
                            aria-label="Yuqoriga ko'tarish"
                            className="w-8 h-8 rounded-lg bg-[#1A110B] border border-amber-500/25 flex items-center justify-center text-stone-300 hover:text-amber-300 cursor-pointer disabled:opacity-30"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={!canMoveDown || busy}
                            onClick={() => handleMoveOrder(task.id, 1)}
                            aria-label="Pastga tushirish"
                            className="w-8 h-8 rounded-lg bg-[#1A110B] border border-amber-500/25 flex items-center justify-center text-stone-300 hover:text-amber-300 cursor-pointer disabled:opacity-30"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Action Row */}
                    <div className="grid grid-cols-2 gap-1.5 pt-2 border-t border-stone-800/80">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => openEditForm(task)}
                        className="min-h-[40px] px-2 rounded-xl bg-[#1A120B] border border-amber-500/30 text-amber-200 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-transform whitespace-nowrap"
                      >
                        <Edit3 className="w-3.5 h-3.5 shrink-0" />
                        Tahrirlash
                      </button>

                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => openTaskClaims(task.id)}
                        className="min-h-[40px] px-2 rounded-xl bg-[#17110E] border border-amber-500/25 text-stone-200 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-transform whitespace-nowrap"
                      >
                        <History className="w-3.5 h-3.5 shrink-0 text-amber-400" />
                        Tarix ({task.completedCount})
                      </button>

                      {!task.isArchived ? (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleToggleActive(task)}
                            className={`min-h-[40px] px-2 rounded-xl border text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-transform whitespace-nowrap ${
                              task.isActive
                                ? 'bg-[#19120B] border-amber-500/35 text-amber-300'
                                : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                            }`}
                          >
                            {task.isActive ? (
                              <>
                                <PauseCircle className="w-3.5 h-3.5 shrink-0" />
                                To&apos;xtatish
                              </>
                            ) : (
                              <>
                                <PlayCircle className="w-3.5 h-3.5 shrink-0" />
                                Faollashtirish
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setPendingArchive(task)}
                            className="min-h-[40px] px-2 rounded-xl bg-[#17110E] border border-stone-700/80 text-stone-300 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-transform whitespace-nowrap hover:border-amber-500/40"
                          >
                            <Archive className="w-3.5 h-3.5 shrink-0" />
                            Arxivlash
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleRestore(task)}
                          className="col-span-2 min-h-[40px] px-2 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform whitespace-nowrap"
                        >
                          <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                          Arxivdan tiklash
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* VIEW 2: MANUAL APPROVAL SUBMISSIONS QUEUE */}
      {viewTab === 'submissions' && (
        <div className="space-y-3">
          <div className="grid grid-cols-4 gap-1 p-1 rounded-2xl bg-[#120C08] border border-amber-500/20">
            {(
              [
                ['pending', 'Kutilmoqda'],
                ['approved', 'Tasdiqlangan'],
                ['rejected', 'Rad etilgan'],
                ['all', 'Barchasi'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setSubmissionFilter(key)}
                className={`min-h-[36px] px-1 text-[10.5px] font-semibold rounded-xl cursor-pointer transition-colors whitespace-nowrap ${
                  submissionFilter === key
                    ? 'bg-amber-500/25 text-amber-200 border border-amber-400/50'
                    : 'text-stone-400 hover:text-stone-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {submissionsLoading ? (
            <div className="rounded-[18px] p-5 bg-[#120C08] border border-stone-800 text-center text-xs text-stone-400">
              So&apos;rovlar yuklanmoqda...
            </div>
          ) : submissions.length === 0 ? (
            <div className="rounded-[18px] p-5 bg-[#120C08] border border-stone-800 text-center text-xs text-stone-400">
              Ushbu filtr bo&apos;yicha qo&apos;lda tasdiqlash so&apos;rovlari mavjud emas.
            </div>
          ) : (
            <div className="space-y-2.5">
              {submissions.map((sub) => (
                <div
                  key={sub.id}
                  className="rounded-[18px] p-3.5 bg-[#120C08] border border-amber-500/25 space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[13px] font-bold text-white leading-snug">
                        {sub.taskTitle}
                      </div>
                      <div className="text-[11px] text-stone-400 mt-0.5">
                        {sub.firstName}
                        {sub.username ? ` (@${sub.username})` : ''}
                        {sub.telegramId ? ` · ID: ${sub.telegramId}` : ''}
                      </div>
                      <div className="flex items-center gap-1.5 mt-1 text-[11px]">
                        <GoldCoinIcon size={13} />
                        <span className="font-bold text-amber-400 tabular-nums">
                          +{formatUzNumber(sub.rewardAmount)}
                        </span>
                        <span className="text-stone-600">·</span>
                        <span className="text-stone-400">{formatShortDate(sub.updatedAt)}</span>
                      </div>
                    </div>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-md shrink-0 ${
                        sub.status === 'pending'
                          ? 'bg-amber-500/15 text-amber-300 border border-amber-500/35'
                          : sub.status === 'approved'
                            ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35'
                            : 'bg-rose-500/15 text-rose-300 border border-rose-500/35'
                      }`}
                    >
                      {sub.status === 'pending'
                        ? 'Kutilmoqda'
                        : sub.status === 'approved'
                          ? 'Tasdiqlangan'
                          : 'Rad etilgan'}
                    </span>
                  </div>

                  {sub.proofNote && (
                    <div className="rounded-xl px-3 py-2 bg-[#0B0705] border border-stone-800 text-[11.5px] text-stone-200 leading-snug">
                      <span className="text-stone-400 font-semibold">Foydalanuvchi izohi: </span>
                      {sub.proofNote}
                    </div>
                  )}

                  {sub.status === 'pending' ? (
                    <div className="space-y-2 pt-1">
                      <input
                        type="text"
                        maxLength={240}
                        value={reviewNotes[sub.id] ?? ''}
                        onChange={(e) =>
                          setReviewNotes((prev) => ({ ...prev, [sub.id]: e.target.value }))
                        }
                        placeholder="Admin izohi (ixtiyoriy, rad etilganda foydalanuvchiga ko'rinadi)"
                        className="w-full min-h-[38px] px-3 rounded-xl bg-[#0B0705] border border-stone-800 text-xs text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleApproveSubmission(sub)}
                          className="min-h-[40px] rounded-xl bg-emerald-500/20 border border-emerald-500/45 text-emerald-300 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform disabled:opacity-50"
                        >
                          <CheckCircle2 className="w-4 h-4" />
                          Tasdiqlash
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleRejectSubmission(sub)}
                          className="min-h-[40px] rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform disabled:opacity-50"
                        >
                          <XCircle className="w-4 h-4" />
                          Rad etish
                        </button>
                      </div>
                    </div>
                  ) : (
                    sub.adminNote && (
                      <div className="text-[11px] text-stone-400">
                        Admin izohi: <span className="text-stone-300">{sub.adminNote}</span>
                      </div>
                    )
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* VIEW 3: TASK CLAIMS HISTORY */}
      {viewTab === 'claims' && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <select
              value={claimsTaskFilter}
              onChange={(e) => setClaimsTaskFilter(e.target.value)}
              className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#120C08] border border-amber-500/25 text-xs text-white focus:outline-none focus:border-amber-400"
            >
              <option value="">Barcha vazifalar bo&apos;yicha</option>
              {(data?.tasks ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title} ({t.completedCount})
                </option>
              ))}
            </select>
          </div>

          {claimsLoading ? (
            <div className="rounded-[18px] p-5 bg-[#120C08] border border-stone-800 text-center text-xs text-stone-400">
              Mukofotlar tarixi yuklanmoqda...
            </div>
          ) : claims.length === 0 ? (
            <div className="rounded-[18px] p-5 bg-[#120C08] border border-stone-800 text-center text-xs text-stone-400">
              Hali tasdiqlangan vazifa mukofotlari mavjud emas.
            </div>
          ) : (
            <div className="space-y-2">
              {claims.map((c) => (
                <div
                  key={c.id}
                  className="rounded-[16px] p-3 bg-[#120C08] border border-amber-500/20 flex items-center justify-between gap-2.5"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-white truncate">{c.taskTitle}</div>
                    <div className="text-[11px] text-stone-400 truncate mt-0.5">
                      {c.firstName}
                      {c.username ? ` (@${c.username})` : ''}
                      {c.telegramId ? ` · ${c.telegramId}` : ''}
                    </div>
                    <div className="flex items-center gap-1 text-[10px] text-stone-500 mt-0.5">
                      <Clock className="w-3 h-3" />
                      {formatShortDate(c.claimedAt)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0 text-xs font-bold text-amber-400 tabular-nums">
                    <GoldCoinIcon size={14} />+{formatUzNumber(c.amount)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
