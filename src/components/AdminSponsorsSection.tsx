import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Edit3,
  History,
  PauseCircle,
  PlayCircle,
  Plus,
  RotateCcw,
  Send,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import {
  AdminSponsorChannel,
  AdminSponsorsOverviewResponse,
  archiveAdminSponsor,
  createAdminSponsor,
  fetchAdminSponsors,
  restoreAdminSponsor,
  updateAdminSponsor,
} from '../services/api';
import { GoldCoinIcon } from './Icons';

interface AdminSponsorsSectionProps {
  adminToken: string;
  openCreateTrigger?: number;
  onNotify: (msg: string) => void;
  onSponsorsChanged: () => void;
}

interface FormState {
  title: string;
  description: string;
  telegramUsername: string;
  inviteUrl: string;
  rewardAmount: string;
  isActive: boolean;
}

const EMPTY_FORM: FormState = {
  title: '',
  description: '',
  telegramUsername: '',
  inviteUrl: '',
  rewardAmount: '2000',
  isActive: true,
};

export const AdminSponsorsSection: React.FC<AdminSponsorsSectionProps> = ({
  adminToken,
  openCreateTrigger = 0,
  onNotify,
  onSponsorsChanged,
}) => {
  const [data, setData] = useState<AdminSponsorsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [subView, setSubView] = useState<'channels' | 'history'>('channels');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [pendingArchive, setPendingArchive] = useState<AdminSponsorChannel | null>(null);

  const formRef = useRef<HTMLFormElement | null>(null);
  const handledTriggerRef = useRef(0);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchAdminSponsors(adminToken);
      setData(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Homiy kanallarni yuklashda xatolik");
    } finally {
      setLoading(false);
    }
  }, [adminToken, onNotify]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const openCreateForm = useCallback(() => {
    setSubView('channels');
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setShowForm(true);
    window.requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }, []);

  useEffect(() => {
    if (openCreateTrigger > 0 && openCreateTrigger !== handledTriggerRef.current) {
      handledTriggerRef.current = openCreateTrigger;
      openCreateForm();
    }
  }, [openCreateTrigger, openCreateForm]);

  const openEditForm = (ch: AdminSponsorChannel) => {
    setEditingId(ch.id);
    setForm({
      title: ch.title,
      description: ch.description,
      telegramUsername: ch.telegramUsername,
      inviteUrl: ch.inviteUrl,
      rewardAmount: String(ch.rewardAmount),
      isActive: ch.isActive,
    });
    setFormError(null);
    setShowForm(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFormError(null);

    const parsedReward = Number(form.rewardAmount);
    if (!Number.isInteger(parsedReward) || parsedReward < 10) {
      setFormError("Mukofot kamida 10 TapCoin (butun son) bo'lishi kerak");
      return;
    }

    setBusy(true);
    try {
      const payload = {
        title: form.title.trim(),
        description: form.description.trim(),
        telegramUsername: form.telegramUsername.trim(),
        inviteUrl: form.inviteUrl.trim(),
        rewardAmount: parsedReward,
        isActive: form.isActive,
      };

      if (editingId) {
        await updateAdminSponsor(adminToken, editingId, payload);
        onNotify('Homiy kanal yangilandi');
      } else {
        await createAdminSponsor(adminToken, payload);
        onNotify("Yangi homiy kanal qo'shildi");
      }

      setShowForm(false);
      setEditingId(null);
      setForm(EMPTY_FORM);
      await loadData();
      onSponsorsChanged();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Saqlashda xatolik');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleActive = async (ch: AdminSponsorChannel) => {
    if (busy || ch.isArchived) return;
    setBusy(true);
    try {
      await updateAdminSponsor(adminToken, ch.id, { isActive: !ch.isActive });
      onNotify(ch.isActive ? `${ch.title} to'xtatildi` : `${ch.title} faollashtirildi`);
      await loadData();
      onSponsorsChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Holatni o'zgartirishda xatolik");
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmArchive = async () => {
    if (!pendingArchive || busy) return;
    setBusy(true);
    try {
      await archiveAdminSponsor(adminToken, pendingArchive.id);
      onNotify(
        `${pendingArchive.title} arxivlandi (barcha mukofot tarixi saqlab qolindi)`,
      );
      setPendingArchive(null);
      await loadData();
      onSponsorsChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Arxivlashda xatolik');
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async (ch: AdminSponsorChannel) => {
    if (busy) return;
    setBusy(true);
    try {
      await restoreAdminSponsor(adminToken, ch.id);
      onNotify(`${ch.title} qayta faollashtirildi`);
      await loadData();
      onSponsorsChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Tiklashda xatolik');
    } finally {
      setBusy(false);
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

  const summary = data?.summary;
  const channels = data?.channels ?? [];
  const history = data?.claimsHistory ?? [];

  return (
    <div className="space-y-3">
      {/* Bot admin permission reminder */}
      <div className="rounded-2xl p-3 bg-amber-950/30 border border-amber-500/35 text-[11px] text-amber-200 leading-relaxed flex items-start gap-2">
        <ShieldCheck className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
        <span>
          Real obuna tekshiruvi (<code>getChatMember</code>) ishlashi uchun{' '}
          <strong className="text-white">@tapcoin_app_bot</strong> ni har bir homiy kanalga{' '}
          <strong className="text-white">Administrator</strong> qilib qo&apos;shing.
        </span>
      </div>

      {/* Summary metrics */}
      <div className="grid grid-cols-3 gap-2">
        <div className="rounded-2xl p-2.5 bg-[#130C08] border border-stone-800 text-center">
          <div className="text-[10px] text-stone-400">Faol kanallar</div>
          <div className="font-display text-base font-bold text-emerald-400 tabular-nums">
            {summary?.activeChannels ?? 0}
          </div>
        </div>
        <div className="rounded-2xl p-2.5 bg-[#130C08] border border-stone-800 text-center">
          <div className="text-[10px] text-stone-400">Tasdiqlangan obuna</div>
          <div className="font-display text-base font-bold text-white tabular-nums">
            {summary?.totalClaims ?? 0}
          </div>
        </div>
        <div className="rounded-2xl p-2.5 bg-[#130C08] border border-amber-500/30 text-center">
          <div className="text-[10px] text-amber-300">Tarqatilgan</div>
          <div className="font-display text-sm font-bold text-amber-400 tabular-nums truncate">
            {formatUzNumber(summary?.totalDistributed ?? 0)}
          </div>
        </div>
      </div>

      {/* Sub-navigation + Add button */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSubView('channels')}
            className={`min-h-[44px] px-3 rounded-xl text-[11.5px] font-semibold cursor-pointer transition-colors whitespace-nowrap ${
              subView === 'channels'
                ? 'bg-amber-500/25 text-amber-300 border border-amber-400/50'
                : 'bg-[#120C08] text-stone-400 border border-stone-800 hover:text-stone-200'
            }`}
          >
            Kanallar ({channels.length})
          </button>
          <button
            type="button"
            onClick={() => setSubView('history')}
            className={`min-h-[44px] px-3 rounded-xl text-[11.5px] font-semibold cursor-pointer transition-colors flex items-center gap-1 whitespace-nowrap ${
              subView === 'history'
                ? 'bg-amber-500/25 text-amber-300 border border-amber-400/50'
                : 'bg-[#120C08] text-stone-400 border border-stone-800 hover:text-stone-200'
            }`}
          >
            <History className="w-3.5 h-3.5 shrink-0" />
            Tarix ({history.length})
          </button>
        </div>

        <button
          type="button"
          onClick={openCreateForm}
          className="min-h-[44px] px-3.5 rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 text-black text-[11.5px] font-bold flex items-center gap-1 cursor-pointer active:scale-95 transition-transform whitespace-nowrap"
        >
          <Plus className="w-3.5 h-3.5 shrink-0" />
          Kanal qo&apos;shish
        </button>
      </div>

      {/* Add / Edit Form */}
      {showForm && (
        <form
          ref={formRef}
          onSubmit={handleSubmit}
          className="rounded-[18px] p-4 bg-[#150E09] border border-amber-500/45 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-amber-300">
              {editingId ? 'Homiy kanalni tahrirlash' : "Yangi homiy kanal qo'shish"}
            </span>
            <button
              type="button"
              onClick={() => {
                setShowForm(false);
                setEditingId(null);
              }}
              className="min-h-[36px] px-2 text-[11px] text-stone-400 hover:text-white cursor-pointer"
            >
              Bekor qilish
            </button>
          </div>

          <div className="space-y-2.5">
            <div>
              <label className="block text-[11px] text-stone-400 mb-1">Kanal nomi *</label>
              <input
                type="text"
                required
                maxLength={80}
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                placeholder="Masalan: TapUz Rasmiy Kanal"
                className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-black/75 border border-stone-700 text-xs text-white focus:outline-none focus:border-amber-400"
              />
            </div>

            <div>
              <label className="block text-[11px] text-stone-400 mb-1">Tavsif</label>
              <input
                type="text"
                maxLength={220}
                value={form.description}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                placeholder="Masalan: Rasmiy yangiliklar va maxsus bonuslar"
                className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-black/75 border border-stone-700 text-xs text-white focus:outline-none focus:border-amber-400"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-stone-400 mb-1">
                  Username yoki Chat ID *
                </label>
                <input
                  type="text"
                  required
                  value={form.telegramUsername}
                  onChange={(e) => setForm((f) => ({ ...f, telegramUsername: e.target.value }))}
                  placeholder="@kanal yoki -100..."
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-black/75 border border-stone-700 text-xs text-white font-mono focus:outline-none focus:border-amber-400"
                />
              </div>

              <div>
                <label className="block text-[11px] text-stone-400 mb-1">
                  Mukofot (TapCoin) *
                </label>
                <input
                  type="number"
                  required
                  min={10}
                  max={1000000}
                  step={1}
                  value={form.rewardAmount}
                  onChange={(e) => setForm((f) => ({ ...f, rewardAmount: e.target.value }))}
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-black/75 border border-stone-700 text-xs text-white tabular-nums focus:outline-none focus:border-amber-400"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-stone-400 mb-1">
                Taklif havolasi (https://t.me/...) *
              </label>
              <input
                type="url"
                required={form.telegramUsername.trim().startsWith('-100')}
                value={form.inviteUrl}
                onChange={(e) => setForm((f) => ({ ...f, inviteUrl: e.target.value }))}
                placeholder="https://t.me/kanal_nomi (yoki +maxfiy_havola)"
                className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-black/75 border border-stone-700 text-xs text-white font-mono focus:outline-none focus:border-amber-400"
              />
            </div>

            <label className="flex items-center gap-2.5 min-h-[36px] text-xs text-stone-300 cursor-pointer">
              <input
                type="checkbox"
                checked={form.isActive}
                onChange={(e) => setForm((f) => ({ ...f, isActive: e.target.checked }))}
                className="w-4 h-4 accent-amber-500"
              />
              <span>Darhol faol kampaniya sifatida ko&apos;rsatish</span>
            </label>
          </div>

          {formError && (
            <div className="rounded-xl px-3 py-2 bg-rose-950/40 border border-rose-500/40 text-[11px] text-rose-200">
              {formError}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full min-h-[44px] rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            {busy ? 'Saqlanmoqda...' : editingId ? "O'zgarishlarni saqlash" : "Kanalni qo'shish"}
          </button>
        </form>
      )}

      {/* CHANNELS LIST */}
      {subView === 'channels' && (
        <div className="space-y-2.5">
          {loading && !data ? (
            <div className="text-center text-xs text-stone-400 py-6">Yuklanmoqda...</div>
          ) : channels.length === 0 ? (
            <div className="rounded-2xl p-5 bg-[#120C08] border border-stone-800/80 text-center space-y-2.5">
              <Send className="w-6 h-6 text-amber-400 mx-auto" />
              <div className="text-xs font-semibold text-white">Hozircha homiy kanallar yo&apos;q</div>
              <p className="text-[11px] text-stone-400">
                Birinchi homiy kanal kampaniyasini qo&apos;shing va Vazifalar bo&apos;limida ko&apos;rsating.
              </p>
              {!showForm && (
                <button
                  type="button"
                  onClick={openCreateForm}
                  className="min-h-[44px] px-4 rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 text-black text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  Birinchi kanalni qo&apos;shish
                </button>
              )}
            </div>
          ) : (
            channels.map((ch) => (
              <div
                key={ch.id}
                className={`rounded-[18px] p-3.5 space-y-2.5 ${
                  ch.isArchived
                    ? 'bg-[#100B0A] border border-stone-800 opacity-75'
                    : ch.isActive
                      ? 'bg-[#150E09] border border-amber-500/40'
                      : 'bg-[#120D09] border border-stone-700/80'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-white truncate">{ch.title}</div>
                    <div className="flex items-center gap-1.5 text-[11px] text-stone-400 mt-0.5 flex-wrap">
                      <span
                        className={`font-semibold ${
                          ch.isArchived
                            ? 'text-stone-400'
                            : ch.isActive
                              ? 'text-emerald-400'
                              : 'text-amber-300'
                        }`}
                      >
                        {ch.isArchived ? 'Arxivlangan' : ch.isActive ? 'Faol' : "To'xtatilgan"}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono truncate">{ch.telegramUsername}</span>
                    </div>
                    {ch.description && (
                      <div className="text-[11px] text-stone-300 mt-1.5 leading-snug">
                        {ch.description}
                      </div>
                    )}
                  </div>

                  <div className="text-right shrink-0">
                    <div className="flex items-center justify-end gap-1 text-xs font-bold text-amber-400 tabular-nums">
                      <GoldCoinIcon size={14} />
                      +{formatUzNumber(ch.rewardAmount)}
                    </div>
                    <div className="text-[10.5px] text-stone-400 mt-0.5 tabular-nums flex items-center justify-end gap-1">
                      <Users className="w-3 h-3" />
                      {ch.completedCount} nafar
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between text-[10.5px] text-stone-400 border-t border-stone-800/80 pt-2 tabular-nums gap-2">
                  <span className="truncate font-mono">{ch.inviteUrl}</span>
                  <span className="shrink-0">Jami: {formatUzNumber(ch.totalDistributed)} TapCoin</span>
                </div>

                {/* Controls */}
                {!ch.isArchived ? (
                  <div className="grid grid-cols-3 gap-1.5 pt-0.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleToggleActive(ch)}
                      className={`min-h-[44px] px-2 rounded-xl text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer border whitespace-nowrap ${
                        ch.isActive
                          ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                          : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                      }`}
                    >
                      {ch.isActive ? (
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
                      onClick={() => openEditForm(ch)}
                      className="min-h-[44px] px-2 rounded-xl bg-stone-800/90 border border-stone-700 text-stone-200 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
                    >
                      <Edit3 className="w-3.5 h-3.5 shrink-0" />
                      Tahrirlash
                    </button>

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setPendingArchive(ch)}
                      className="min-h-[44px] px-2 rounded-xl bg-rose-500/15 border border-rose-500/35 text-rose-300 text-[11px] font-semibold flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
                    >
                      <Archive className="w-3.5 h-3.5 shrink-0" />
                      Arxivlash
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleRestore(ch)}
                    className="w-full min-h-[44px] rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[11px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                    Arxivdan qayta tiklash
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* REWARD DISTRIBUTION HISTORY */}
      {subView === 'history' && (
        <div className="space-y-2">
          {history.length === 0 ? (
            <div className="rounded-2xl p-5 bg-[#120C08] border border-stone-800/80 text-center text-xs text-stone-400">
              Hali tasdiqlangan homiy kanal mukofotlari tarqatilmagan
            </div>
          ) : (
            history.map((item) => (
              <div
                key={item.id}
                className="rounded-[14px] p-3 bg-[#120C08] border border-stone-800/80 flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-white truncate">
                    {item.firstName}{' '}
                    {item.username && (
                      <span className="text-stone-400 font-normal">@{item.username}</span>
                    )}
                  </div>
                  <div className="text-[11px] text-amber-300/90 truncate mt-0.5">
                    {item.channelTitle} ({item.channelUsername})
                  </div>
                  <div className="text-[10.5px] text-stone-500 tabular-nums mt-0.5">
                    TG ID: {item.telegramId} · {item.memberStatus} · {formatDateTime(item.claimedAt)}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="flex items-center justify-end gap-1 text-xs font-bold text-emerald-400 tabular-nums">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    +{formatUzNumber(item.rewardAmount)}
                  </div>
                  <div className="text-[10px] text-stone-500">TapCoin</div>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Safe Archive Confirmation Dialog */}
      {pendingArchive && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          onClick={() => setPendingArchive(null)}
        >
          <div
            className="w-full max-w-[380px] rounded-[24px] bg-[#120A07] border border-amber-500/50 p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 text-amber-400">
              <Archive className="w-5 h-5 shrink-0" />
              <h4 className="font-display text-base font-bold text-white">
                Homiy kanalni arxivlash
              </h4>
            </div>
            <p className="text-xs text-stone-300 leading-relaxed">
              <strong className="text-white">{pendingArchive.title}</strong> foydalanuvchilar uchun
              yashiriladi va nofaol qilinadi. Ushbu kanal bo&apos;yicha tarqatilgan barcha tarixiy
              mukofot yozuvlari va foydalanuvchi balanslari bazada to&apos;liq saqlanib qoladi.
            </p>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setPendingArchive(null)}
                className="min-h-[40px] rounded-xl bg-stone-800 text-stone-200 text-xs font-semibold cursor-pointer"
              >
                Bekor qilish
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleConfirmArchive}
                className="min-h-[40px] rounded-xl bg-rose-500 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {busy ? 'Bajarilmoqda...' : 'Arxivlash'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
