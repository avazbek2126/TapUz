import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ClipboardCheck,
  Edit3,
  Instagram,
  PauseCircle,
  PlayCircle,
  Plus,
  RotateCcw,
  Send,
  ShieldCheck,
  Star,
  Users,
  Youtube,
  Zap,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import {
  AdminDynamicTask,
  AdminTasksOverviewResponse,
  archiveAdminTaskApi,
  createAdminTaskApi,
  DynamicTaskCategory,
  DynamicTaskType,
  fetchAdminTasks,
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

type StatusFilter = 'all' | 'active' | 'inactive' | 'archived';

interface TaskFormState {
  title: string;
  description: string;
  taskType: DynamicTaskType;
  category: DynamicTaskCategory;
  rewardAmount: string;
  targetUrl: string;
  telegramTarget: string;
  targetTaps: string;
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
  targetTaps: '100',
  displayOrder: '0',
  isActive: true,
};

const TASK_TYPE_LABELS: Record<DynamicTaskType, string> = {
  telegram_channel: 'Telegram kanal obunasi',
  telegram_group: "Telegram guruhga qo'shilish",
  instagram: 'Instagram kuzatish',
  youtube: 'YouTube obuna',
  tap_milestone: 'Tap maqsadi (bosishlar)',
  custom: 'Maxsus vazifa',
};

const CATEGORY_LABELS: Record<DynamicTaskCategory, string> = {
  barchasi: 'Barchasi',
  ijtimoiy: 'Ijtimoiy',
  faollik: 'Faollik',
};

const VERIFICATION_LABELS: Record<string, string> = {
  telegram_member: 'Telegram Bot (getChatMember)',
  tap_milestone: 'Server tap hisoblagichi',
  link_visit: 'Havola + server tekshiruvi',
};

export const AdminTasksSection: React.FC<AdminTasksSectionProps> = ({
  adminToken,
  openCreateTrigger = 0,
  onNotify,
  onTasksChanged,
}) => {
  const [data, setData] = useState<AdminTasksOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<TaskFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [pendingArchive, setPendingArchive] = useState<AdminDynamicTask | null>(null);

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

  useEffect(() => {
    loadData();
  }, [loadData]);

  const openCreateForm = useCallback(() => {
    const nextOrder =
      (data?.tasks.filter((t) => !t.isArchived).reduce((m, t) => Math.max(m, t.displayOrder), 0) ??
        0) + 1;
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
    setEditingId(task.id);
    setForm({
      title: task.title,
      description: task.description,
      taskType: task.taskType,
      category: task.category,
      rewardAmount: String(task.rewardAmount),
      targetUrl: task.targetUrl ?? '',
      telegramTarget: task.telegramTarget ?? '',
      targetTaps: task.targetTaps ? String(task.targetTaps) : '100',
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
    setForm((prev) => ({
      ...prev,
      taskType: nextType,
      category: nextType === 'tap_milestone' ? 'faollik' : prev.category === 'faollik' ? 'ijtimoiy' : prev.category,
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

    const isTelegram = form.taskType === 'telegram_channel' || form.taskType === 'telegram_group';
    const isTap = form.taskType === 'tap_milestone';
    const parsedTargetTaps = isTap ? Number(form.targetTaps) : null;
    if (isTap && (!Number.isInteger(parsedTargetTaps) || (parsedTargetTaps ?? 0) < 1)) {
      setFormError("Tap maqsadi 1 dan katta butun son bo'lishi kerak");
      return;
    }

    setBusy(true);
    try {
      const payload = {
        title: form.title.trim(),
        description: form.description.trim(),
        taskType: form.taskType,
        category: form.category,
        rewardAmount: parsedReward,
        targetUrl: isTap ? null : form.targetUrl.trim() || null,
        telegramTarget: isTelegram ? form.telegramTarget.trim() || null : null,
        targetTaps: parsedTargetTaps,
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

  const nonArchivedTasks = (data?.tasks ?? []).filter((t) => !t.isArchived);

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

  const renderTaskIcon = (type: DynamicTaskType) => {
    const cls = 'w-4 h-4 text-amber-400';
    switch (type) {
      case 'telegram_channel':
        return <Send className={cls} />;
      case 'telegram_group':
        return <Users className={cls} />;
      case 'instagram':
        return <Instagram className={cls} />;
      case 'youtube':
        return <Youtube className={cls} />;
      case 'tap_milestone':
        return <Zap className={cls} />;
      default:
        return <Star className={cls} />;
    }
  };

  const filteredTasks = (data?.tasks ?? []).filter((t) => {
    if (statusFilter === 'active') return t.isActive && !t.isArchived;
    if (statusFilter === 'inactive') return !t.isActive && !t.isArchived;
    if (statusFilter === 'archived') return t.isArchived;
    return true;
  });

  const isTelegramForm =
    form.taskType === 'telegram_channel' || form.taskType === 'telegram_group';
  const isTapForm = form.taskType === 'tap_milestone';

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
          className="min-h-[44px] px-3.5 rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-xs flex items-center gap-1.5 cursor-pointer active:scale-95 transition-transform whitespace-nowrap shrink-0"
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
          <div className="text-[10px] text-amber-300">Nofaol</div>
          <div className="font-display text-base font-bold text-amber-300 tabular-nums">
            {data?.summary.inactiveTasks ?? 0}
          </div>
        </div>
        <div className="rounded-2xl p-2.5 bg-[#130C08] border border-stone-800 text-center">
          <div className="text-[10px] text-stone-400">Arxiv</div>
          <div className="font-display text-base font-bold text-stone-300 tabular-nums">
            {data?.summary.archivedTasks ?? 0}
          </div>
        </div>
        <div className="rounded-2xl p-2.5 bg-[#130C08] border border-amber-500/25 text-center">
          <div className="text-[10px] text-stone-400">Bajarildi</div>
          <div className="font-display text-base font-bold text-amber-400 tabular-nums">
            {data?.summary.totalCompletions ?? 0}
          </div>
        </div>
      </div>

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
              Mukofotni o&apos;zgartirish faqat keyingi bajarishlarga ta&apos;sir qiladi. Avval berilgan
              TapCoin balanslari va tarix o&apos;zgarmaydi.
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
            <label className="text-[11px] font-semibold text-stone-300">Tavsif</label>
            <input
              type="text"
              maxLength={240}
              value={form.description}
              onChange={(e) => setForm((p) => ({ ...p, description: e.target.value }))}
              placeholder="Qisqa izoh (ixtiyoriy)"
              className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-stone-300">Vazifa turi *</label>
              <select
                value={form.taskType}
                onChange={(e) => handleTaskTypeChange(e.target.value as DynamicTaskType)}
                className="w-full min-h-[44px] px-2.5 rounded-xl bg-[#0B0705] border border-amber-500/30 text-xs text-white focus:outline-none focus:border-amber-400"
              >
                {(Object.keys(TASK_TYPE_LABELS) as DynamicTaskType[]).map((key) => (
                  <option key={key} value={key}>
                    {TASK_TYPE_LABELS[key]}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-stone-300">Kategoriya *</label>
              <select
                value={form.category}
                onChange={(e) =>
                  setForm((p) => ({ ...p, category: e.target.value as DynamicTaskCategory }))
                }
                className="w-full min-h-[44px] px-2.5 rounded-xl bg-[#0B0705] border border-amber-500/30 text-xs text-white focus:outline-none focus:border-amber-400"
              >
                <option value="barchasi">Barchasi</option>
                <option value="ijtimoiy">Ijtimoiy</option>
                <option value="faollik">Faollik</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-stone-300">
                Mukofot (TapCoin) *
              </label>
              <input
                type="number"
                required
                min={1}
                max={1000000}
                value={form.rewardAmount}
                onChange={(e) => setForm((p) => ({ ...p, rewardAmount: e.target.value }))}
                className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white tabular-nums focus:outline-none focus:border-amber-400"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-stone-300">Tartib raqami</label>
              <input
                type="number"
                min={0}
                max={9999}
                value={form.displayOrder}
                onChange={(e) => setForm((p) => ({ ...p, displayOrder: e.target.value }))}
                className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white tabular-nums focus:outline-none focus:border-amber-400"
              />
            </div>
          </div>

          {isTelegramForm && (
            <div className="space-y-2.5 rounded-2xl p-3 bg-[#0D0906] border border-amber-500/25">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                <span>Tekshiruv: Telegram Bot obuna tekshiruvi (getChatMember)</span>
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
                  placeholder="https://t.me/TapUzOfficial (ochiq kanalda avtomatik to'ldiriladi)"
                  className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                />
              </div>
              <p className="text-[10.5px] text-stone-400 leading-snug">
                Bot ushbu kanal yoki guruhda administrator bo&apos;lishi shart, aks holda obunani
                serverda tekshirish ishlamaydi.
              </p>
            </div>
          )}

          {isTapForm && (
            <div className="space-y-2 rounded-2xl p-3 bg-[#0D0906] border border-amber-500/25">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
                <Zap className="w-3.5 h-3.5 shrink-0" />
                <span>Tekshiruv: Server tap hisoblagichi</span>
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
                  placeholder="50, 250, 1000..."
                  className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white tabular-nums focus:outline-none focus:border-amber-400"
                />
              </div>
            </div>
          )}

          {!isTelegramForm && !isTapForm && (
            <div className="space-y-2 rounded-2xl p-3 bg-[#0D0906] border border-amber-500/25">
              <div className="text-[11px] font-semibold text-amber-300">
                Tekshiruv: Havola + serverda qayta olishdan himoya
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-stone-300">
                  Manzil havolasi (https://...) {form.taskType !== 'custom' ? '*' : '(ixtiyoriy)'}
                </label>
                <input
                  type="url"
                  required={form.taskType === 'instagram' || form.taskType === 'youtube'}
                  value={form.targetUrl}
                  onChange={(e) => setForm((p) => ({ ...p, targetUrl: e.target.value }))}
                  placeholder="https://instagram.com/... yoki https://youtube.com/..."
                  className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0705] border border-amber-500/30 text-sm text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400"
                />
              </div>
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
            {busy ? 'Saqlanmoqda...' : editingId ? "O'zgarishlarni saqlash" : 'Vazifani yaratish'}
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
            <strong className="text-white tabular-nums">{pendingArchive.completedCount}</strong> ta
            bajarilish tarixi va foydalanuvchi balanslari to&apos;liq saqlanib qoladi.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setPendingArchive(null)}
              className="min-h-[44px] rounded-xl bg-[#140D08] border border-stone-700 text-stone-300 text-xs font-semibold cursor-pointer"
            >
              Bekor qilish
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleArchiveConfirmed}
              className="min-h-[44px] rounded-xl bg-amber-500 text-black text-xs font-bold cursor-pointer disabled:opacity-55"
            >
              Arxivlash
            </button>
          </div>
        </div>
      )}

      {/* Filter Tabs */}
      <div className="grid grid-cols-4 gap-1 p-1 rounded-2xl bg-[#120C08] border border-amber-500/20">
        {(
          [
            ['all', 'Barchasi'],
            ['active', 'Faol'],
            ['inactive', 'Nofaol'],
            ['archived', 'Arxiv'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setStatusFilter(key)}
            className={`min-h-[40px] py-1.5 px-1 text-[11px] font-semibold rounded-xl cursor-pointer transition-colors whitespace-nowrap ${
              statusFilter === key
                ? 'bg-amber-500/25 text-amber-200 border border-amber-400/50'
                : 'text-stone-400 hover:text-stone-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Tasks List */}
      {loading && !data ? (
        <div className="rounded-[18px] p-5 bg-[#120C08] border border-stone-800 text-center text-xs text-stone-400">
          Vazifalar yuklanmoqda...
        </div>
      ) : filteredTasks.length === 0 ? (
        <div className="rounded-[18px] p-5 bg-[#120C08] border border-stone-800 text-center text-xs text-stone-400">
          Ushbu filtr bo&apos;yicha vazifalar topilmadi.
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
                        <span>{CATEGORY_LABELS[task.category] ?? task.category}</span>
                        <span aria-hidden="true">·</span>
                        <span>Tartib #{task.displayOrder}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-stone-400 mt-1 tabular-nums">
                        <span className="inline-flex items-center gap-1 text-amber-400 font-bold">
                          <GoldCoinIcon size={13} />+{formatUzNumber(task.rewardAmount)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{VERIFICATION_LABELS[task.verificationMethod] ?? task.verificationMethod}</span>
                        <span aria-hidden="true">·</span>
                        <span>{task.completedCount} ta bajarilgan</span>
                      </div>
                      {(task.telegramTarget || task.targetTaps || task.targetUrl) && (
                        <div className="text-[10.5px] text-stone-500 mt-1 truncate font-mono">
                          {task.telegramTarget
                            ? task.telegramTarget
                            : task.targetTaps
                              ? `${formatUzNumber(task.targetTaps)} tap maqsadi`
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
                        className="w-9 h-9 rounded-lg bg-[#1A110B] border border-amber-500/25 flex items-center justify-center text-stone-300 hover:text-amber-300 cursor-pointer disabled:opacity-30"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={!canMoveDown || busy}
                        onClick={() => handleMoveOrder(task.id, 1)}
                        aria-label="Pastga tushirish"
                        className="w-9 h-9 rounded-lg bg-[#1A110B] border border-amber-500/25 flex items-center justify-center text-stone-300 hover:text-amber-300 cursor-pointer disabled:opacity-30"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                {/* Action Row */}
                <div className="grid grid-cols-3 gap-2 pt-1 border-t border-stone-800/80">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => openEditForm(task)}
                    className="min-h-[42px] px-2 rounded-xl bg-[#1A120B] border border-amber-500/30 text-amber-200 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-transform whitespace-nowrap"
                  >
                    <Edit3 className="w-3.5 h-3.5 shrink-0" />
                    Tahrirlash
                  </button>

                  {!task.isArchived ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleToggleActive(task)}
                        className={`min-h-[42px] px-2 rounded-xl border text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-transform whitespace-nowrap ${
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
                        className="min-h-[42px] px-2 rounded-xl bg-[#17110E] border border-stone-700/80 text-stone-300 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer active:scale-95 transition-transform whitespace-nowrap hover:border-amber-500/40"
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
                      className="col-span-2 min-h-[42px] px-2 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-transform whitespace-nowrap"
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
    </div>
  );
};
