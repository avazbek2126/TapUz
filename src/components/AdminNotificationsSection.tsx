import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  RefreshCw,
  Search,
  Send,
  ShieldOff,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { formatUzNumber } from '../data/gameData';
import {
  type AdminNotificationCampaign,
  type AdminNotificationRecipient,
  type AdminNotificationsOverviewResponse,
  fetchAdminNotificationCampaign,
  fetchAdminNotificationsOverview,
  searchAdminNotificationRecipients,
  sendAdminNotificationApi,
} from '../services/api';

interface AdminNotificationsSectionProps {
  adminToken: string;
  onNotify: (msg: string) => void;
  onCampaignCompleted?: () => void;
}

function generateIdempotencyKey(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  return `ntf_${rand.slice(0, 28)}`;
}

export const AdminNotificationsSection: React.FC<AdminNotificationsSectionProps> = ({
  adminToken,
  onNotify,
  onCampaignCompleted,
}) => {
  const [overview, setOverview] = useState<AdminNotificationsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Composer state
  const [audience, setAudience] = useState<'all' | 'selected'>('all');
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [includeOpenAppButton, setIncludeOpenAppButton] = useState(true);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => generateIdempotencyKey());

  // Selected users search
  const [recipientQuery, setRecipientQuery] = useState('');
  const [recipientLoading, setRecipientLoading] = useState(false);
  const [recipientResults, setRecipientResults] = useState<AdminNotificationRecipient[]>([]);
  const [selectedUsers, setSelectedUsers] = useState<AdminNotificationRecipient[]>([]);

  // Preview + Confirmation state
  const [previewOpen, setPreviewOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [activeCampaign, setActiveCampaign] = useState<AdminNotificationCampaign | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchAdminNotificationsOverview(adminToken);
      setOverview(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load notifications data');
    } finally {
      setLoading(false);
    }
  }, [adminToken]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  // Search eligible recipients when admin picks "selected" audience
  useEffect(() => {
    if (audience !== 'selected') return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setRecipientLoading(true);
      try {
        const res = await searchAdminNotificationRecipients(adminToken, recipientQuery);
        if (!cancelled) {
          setRecipientResults(res.recipients);
        }
      } catch {
        if (!cancelled) {
          setRecipientResults([]);
        }
      } finally {
        if (!cancelled) {
          setRecipientLoading(false);
        }
      }
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [adminToken, audience, recipientQuery]);

  // Poll live delivery progress if a broadcast is running in background
  useEffect(() => {
    if (!activeCampaign || activeCampaign.status !== 'sending') return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const res = await fetchAdminNotificationCampaign(adminToken, activeCampaign.id);
        if (cancelled) return;
        setActiveCampaign(res.campaign);
        if (res.campaign.status !== 'sending') {
          await loadOverview();
          onCampaignCompleted?.();
        }
      } catch {
        // retry on next tick
      }
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeCampaign, adminToken, loadOverview, onCampaignCompleted]);

  const resetDraftIdempotency = () => {
    setIdempotencyKey(generateIdempotencyKey());
  };

  const toggleRecipient = (recipient: AdminNotificationRecipient) => {
    setSelectedUsers((prev) => {
      const exists = prev.some((u) => u.id === recipient.id);
      if (exists) {
        return prev.filter((u) => u.id !== recipient.id);
      }
      return [...prev, recipient];
    });
    resetDraftIdempotency();
  };

  const trimmedMessage = message.trim();
  const trimmedTitle = title.trim();
  const targetCount =
    audience === 'all'
      ? (overview?.eligibleUsersCount ?? 0)
      : selectedUsers.length;
  const canPreview =
    trimmedMessage.length > 0 &&
    trimmedMessage.length <= 3500 &&
    (audience === 'all' ? targetCount > 0 : selectedUsers.length > 0) &&
    Boolean(overview?.botConfigured);

  const handleOpenPreview = () => {
    setSendError(null);
    if (!overview?.botConfigured) {
      setSendError('Telegram bot token is not configured on the server.');
      return;
    }
    if (!trimmedMessage) {
      setSendError('Please enter a notification message.');
      return;
    }
    if (audience === 'selected' && selectedUsers.length === 0) {
      setSendError('Select at least one eligible user.');
      return;
    }
    if (audience === 'all' && (overview?.eligibleUsersCount ?? 0) === 0) {
      setSendError('No eligible verified Telegram users are currently available.');
      return;
    }
    setPreviewOpen(true);
  };

  const handleConfirmSend = async () => {
    if (sending) return;
    setSending(true);
    setSendError(null);
    try {
      const res = await sendAdminNotificationApi(adminToken, {
        audience,
        recipientUserIds:
          audience === 'selected' ? selectedUsers.map((u) => u.id) : undefined,
        title: trimmedTitle || null,
        message: trimmedMessage,
        includeOpenAppButton,
        idempotencyKey,
      });

      setActiveCampaign(res.campaign);
      setPreviewOpen(false);
      setTitle('');
      setMessage('');
      setSelectedUsers([]);
      resetDraftIdempotency();

      if (res.duplicate) {
        onNotify('Duplicate send prevented — showing previous campaign result.');
      } else if (res.campaign.status === 'sending') {
        onNotify('Notification broadcast started — tracking delivery progress.');
      } else {
        onNotify(
          `Delivery complete: ${res.campaign.sentCount} sent, ${res.campaign.failedCount} failed, ${res.campaign.blockedCount} blocked.`,
        );
      }

      await loadOverview();
      onCampaignCompleted?.();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to send notification');
    } finally {
      setSending(false);
    }
  };

  const progressPct =
    activeCampaign && activeCampaign.totalTargeted > 0
      ? Math.min(
          100,
          Math.round((activeCampaign.processedCount / activeCampaign.totalTargeted) * 100),
        )
      : 0;

  return (
    <div className="space-y-3">
      {/* Header & Eligibility Summary */}
      <div className="rounded-[20px] p-3.5 bg-[#150E09] border border-amber-500/35 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
              <Bell className="w-4 h-4 text-amber-400" />
            </div>
            <div className="min-w-0">
              <h4 className="font-display text-sm font-bold text-white leading-tight">
                Notifications Center
              </h4>
              <p className="text-[11px] text-stone-400 truncate">
                Telegram Bot · Automatic + Admin Broadcasts
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={loading}
            onClick={loadOverview}
            className="shrink-0 min-h-[38px] px-3 rounded-xl bg-[#1D140C] border border-amber-500/40 text-amber-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        <div className="grid grid-cols-3 gap-2">
          <div className="rounded-xl p-2.5 bg-[#100A06] border border-amber-500/25 text-center">
            <div className="text-[10px] text-stone-400">Eligible Users</div>
            <div className="font-display text-base font-bold text-amber-300 tabular-nums">
              {formatUzNumber(overview?.eligibleUsersCount ?? 0)}
            </div>
          </div>
          <div className="rounded-xl p-2.5 bg-[#100A06] border border-stone-800 text-center">
            <div className="text-[10px] text-stone-400">Blocked / Inactive</div>
            <div className="font-display text-base font-bold text-stone-300 tabular-nums">
              {formatUzNumber(overview?.blockedUsersCount ?? 0)}
            </div>
          </div>
          <div className="rounded-xl p-2.5 bg-[#100A06] border border-emerald-500/25 text-center">
            <div className="text-[10px] text-emerald-300">Auto Sent</div>
            <div className="font-display text-base font-bold text-emerald-300 tabular-nums">
              {formatUzNumber(overview?.recentAutoNotificationsCount ?? 0)}
            </div>
          </div>
        </div>

        {overview && !overview.botConfigured && (
          <div className="rounded-xl p-2.5 bg-amber-950/40 border border-amber-500/40 flex items-start gap-2 text-[11px] text-amber-200">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span>
              TELEGRAM_BOT_TOKEN is not configured on the server. Outgoing notifications are paused.
            </span>
          </div>
        )}

        {error && (
          <div className="rounded-xl p-2.5 bg-rose-950/35 border border-rose-500/40 flex items-start gap-2 text-[11px] text-rose-200">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span className="break-words">{error}</span>
          </div>
        )}
      </div>

      {/* Live Delivery Progress & Final Result Banner */}
      {activeCampaign && (
        <div className="rounded-[20px] p-3.5 bg-[#120D08] border border-amber-400/50 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {activeCampaign.status === 'sending' ? (
                <Clock className="w-4 h-4 text-amber-400 animate-pulse shrink-0" />
              ) : activeCampaign.status === 'completed' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              ) : (
                <XCircle className="w-4 h-4 text-rose-400 shrink-0" />
              )}
              <div className="text-xs font-bold text-white truncate">
                {activeCampaign.status === 'sending'
                  ? `Sending... (${activeCampaign.processedCount}/${activeCampaign.totalTargeted})`
                  : activeCampaign.status === 'completed'
                    ? 'Delivery Completed'
                    : 'Delivery Failed'}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setActiveCampaign(null)}
              aria-label="Close delivery status"
              className="w-7 h-7 rounded-lg bg-stone-900 border border-stone-700 text-stone-400 flex items-center justify-center cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="h-2 w-full rounded-full bg-stone-900 overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-amber-400 to-orange-500 transition-all duration-300"
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-xl p-2 bg-emerald-950/30 border border-emerald-500/30">
              <div className="text-[10px] text-emerald-300">Sent</div>
              <div className="font-display text-sm font-bold text-emerald-300 tabular-nums">
                {activeCampaign.sentCount}
              </div>
            </div>
            <div className="rounded-xl p-2 bg-rose-950/30 border border-rose-500/30">
              <div className="text-[10px] text-rose-300">Failed</div>
              <div className="font-display text-sm font-bold text-rose-300 tabular-nums">
                {activeCampaign.failedCount}
              </div>
            </div>
            <div className="rounded-xl p-2 bg-amber-950/30 border border-amber-500/30">
              <div className="text-[10px] text-amber-300">Blocked</div>
              <div className="font-display text-sm font-bold text-amber-300 tabular-nums">
                {activeCampaign.blockedCount}
              </div>
            </div>
          </div>

          {activeCampaign.errorSummary && (
            <p className="text-[10.5px] text-rose-300 break-words">
              Last note: {activeCampaign.errorSummary}
            </p>
          )}
        </div>
      )}

      {/* Composer Card */}
      <div className="rounded-[20px] p-4 bg-[#150E09] border border-amber-500/35 space-y-3">
        <div className="text-xs font-bold text-white flex items-center gap-1.5">
          <Send className="w-3.5 h-3.5 text-amber-400" />
          <span>Compose Announcement</span>
        </div>

        {/* Audience Selector */}
        <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[#0F0A06] border border-stone-800">
          <button
            type="button"
            onClick={() => {
              setAudience('all');
              setPreviewOpen(false);
              resetDraftIdempotency();
            }}
            className={`min-h-[40px] px-2 rounded-lg text-[11.5px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
              audience === 'all'
                ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                : 'text-stone-400 hover:text-stone-200'
            }`}
          >
            <Users className="w-3.5 h-3.5 shrink-0" />
            <span>All Eligible ({overview?.eligibleUsersCount ?? 0})</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setAudience('selected');
              setPreviewOpen(false);
              resetDraftIdempotency();
            }}
            className={`min-h-[40px] px-2 rounded-lg text-[11.5px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
              audience === 'selected'
                ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-black'
                : 'text-stone-400 hover:text-stone-200'
            }`}
          >
            <Check className="w-3.5 h-3.5 shrink-0" />
            <span>Selected ({selectedUsers.length})</span>
          </button>
        </div>

        {/* Selected Users Picker */}
        {audience === 'selected' && (
          <div className="space-y-2 rounded-2xl p-3 bg-[#100A06] border border-amber-500/25">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-stone-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={recipientQuery}
                onChange={(e) => setRecipientQuery(e.target.value)}
                placeholder="Search by name, @username, or Telegram ID..."
                className="w-full min-h-[40px] pl-8 pr-3 rounded-xl bg-[#18100A] border border-stone-800 text-xs text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400/60"
              />
            </div>

            {selectedUsers.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {selectedUsers.map((u) => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => toggleRecipient(u)}
                    className="px-2.5 py-1 rounded-lg bg-amber-500/20 border border-amber-400/50 text-[11px] text-amber-200 font-medium flex items-center gap-1 cursor-pointer"
                  >
                    <span className="truncate max-w-[140px]">{u.firstName}</span>
                    <X className="w-3 h-3 shrink-0" />
                  </button>
                ))}
              </div>
            )}

            <div className="max-h-40 overflow-y-auto space-y-1 pr-0.5">
              {recipientLoading ? (
                <div className="text-[11px] text-stone-400 text-center py-3">Searching...</div>
              ) : recipientResults.length === 0 ? (
                <div className="text-[11px] text-stone-500 text-center py-3">
                  No eligible verified Telegram users found.
                </div>
              ) : (
                recipientResults.map((u) => {
                  const isSelected = selectedUsers.some((s) => s.id === u.id);
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => toggleRecipient(u)}
                      className={`w-full px-2.5 py-2 rounded-xl border text-left flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-amber-500/15 border-amber-400/60'
                          : 'bg-[#150E09] border-stone-800/80 hover:border-amber-500/35'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate">
                          {u.firstName}
                          {u.username ? (
                            <span className="text-stone-400 font-normal"> @{u.username}</span>
                          ) : null}
                        </div>
                        <div className="text-[10px] text-stone-400 tabular-nums">
                          ID: {u.telegramId} · {u.levelName}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {u.isBlocked && (
                          <span className="text-[10px] text-rose-300 flex items-center gap-0.5">
                            <ShieldOff className="w-3 h-3" />
                            Blocked
                          </span>
                        )}
                        <div
                          className={`w-5 h-5 rounded-md border flex items-center justify-center ${
                            isSelected
                              ? 'bg-amber-400 border-amber-400 text-black'
                              : 'border-stone-600'
                          }`}
                        >
                          {isSelected && <Check className="w-3.5 h-3.5" />}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Title Input */}
        <div className="space-y-1">
          <label className="text-[11px] font-semibold text-stone-300 block">
            Announcement Title (optional)
          </label>
          <input
            type="text"
            maxLength={120}
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              setPreviewOpen(false);
              resetDraftIdempotency();
            }}
            placeholder="e.g. Weekend Bonus Event!"
            className="w-full min-h-[42px] px-3 rounded-xl bg-[#100A06] border border-stone-800 text-xs text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400/60"
          />
        </div>

        {/* Message Body */}
        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <label className="text-[11px] font-semibold text-stone-300">Message</label>
            <span className="text-[10px] text-stone-500 tabular-nums">
              {message.length}/3500
            </span>
          </div>
          <textarea
            rows={4}
            maxLength={3500}
            value={message}
            onChange={(e) => {
              setMessage(e.target.value);
              setPreviewOpen(false);
              resetDraftIdempotency();
            }}
            placeholder="Write your announcement message for Telegram users..."
            className="w-full p-3 rounded-xl bg-[#100A06] border border-stone-800 text-xs text-white placeholder:text-stone-500 focus:outline-none focus:border-amber-400/60 resize-y"
          />
        </div>

        {/* Open Mini App Button Toggle */}
        <label className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-[#100A06] border border-stone-800 cursor-pointer">
          <span className="text-[11.5px] text-stone-200 font-medium">
            Include &quot;Open TapUz App&quot; button
          </span>
          <input
            type="checkbox"
            checked={includeOpenAppButton}
            onChange={(e) => {
              setIncludeOpenAppButton(e.target.checked);
              resetDraftIdempotency();
            }}
            className="accent-amber-400 w-4 h-4 cursor-pointer"
          />
        </label>

        {sendError && (
          <div className="rounded-xl p-2.5 bg-rose-950/35 border border-rose-500/40 text-[11px] text-rose-200 break-words">
            {sendError}
          </div>
        )}

        {/* Preview & Confirmation Box */}
        {previewOpen ? (
          <div className="rounded-2xl p-3.5 bg-[#0D0906] border border-amber-400/60 space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-xs font-bold text-amber-300 flex items-center gap-1.5">
                <Eye className="w-3.5 h-3.5" />
                <span>Message Preview &amp; Confirm</span>
              </div>
              <span className="text-[10.5px] text-stone-400 tabular-nums">
                {audience === 'all'
                  ? `All eligible (${targetCount})`
                  : `Selected (${targetCount})`}
              </span>
            </div>

            {/* Simulated Telegram Message Bubble */}
            <div className="rounded-2xl p-3 bg-[#1A130D] border border-amber-500/25 space-y-2">
              <div className="text-xs font-bold text-white">
                📣 {trimmedTitle || "TapUz e'loni"}
              </div>
              <div className="text-xs text-stone-200 whitespace-pre-wrap break-words leading-relaxed">
                {trimmedMessage}
              </div>
              {includeOpenAppButton && (
                <div className="pt-1">
                  <div className="w-full py-2 rounded-xl bg-amber-500/15 border border-amber-400/40 text-center text-[11px] font-semibold text-amber-300">
                    ⚡️ TapUz ilovasini ochish
                  </div>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={sending}
                onClick={() => setPreviewOpen(false)}
                className="min-h-[44px] rounded-xl bg-[#19110A] border border-stone-700 text-stone-300 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={sending}
                onClick={handleConfirmSend}
                className="min-h-[44px] rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5 shrink-0" />
                <span>{sending ? 'Sending...' : 'Confirm & Send'}</span>
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            disabled={!canPreview || sending}
            onClick={handleOpenPreview}
            className="w-full min-h-[44px] rounded-xl bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500 text-black font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-transform disabled:opacity-45"
          >
            <Eye className="w-4 h-4 shrink-0" />
            <span>Preview &amp; Confirm</span>
          </button>
        )}
      </div>

      {/* Sent Message History */}
      <div className="rounded-[20px] p-4 bg-[#150E09] border border-amber-500/30 space-y-2.5">
        <div className="flex items-center justify-between">
          <h5 className="text-xs font-bold text-white">Sent Message History</h5>
          <span className="text-[10.5px] text-stone-400 tabular-nums">
            {overview?.history.length ?? 0} campaigns
          </span>
        </div>

        {loading && !overview ? (
          <div className="text-center text-xs text-stone-400 py-5">Loading history...</div>
        ) : !overview || overview.history.length === 0 ? (
          <div className="rounded-xl p-4 bg-[#100A06] border border-stone-800/80 text-center text-[11.5px] text-stone-400">
            No admin announcements have been sent yet.
          </div>
        ) : (
          <div className="space-y-2">
            {overview.history.map((item) => (
              <div
                key={item.id}
                className="rounded-2xl p-3 bg-[#100A06] border border-stone-800/90 space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-white truncate">
                      {item.title || "TapUz e'loni"}
                    </div>
                    <div className="text-[10px] text-stone-400">
                      {new Date(item.createdAt).toLocaleString('uz-UZ')} ·{' '}
                      {item.audience === 'all' ? 'All eligible' : 'Selected users'} (
                      {item.totalTargeted})
                    </div>
                  </div>
                  <span
                    className={`shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-lg border ${
                      item.status === 'completed'
                        ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300'
                        : item.status === 'sending'
                          ? 'bg-amber-950/40 border-amber-500/40 text-amber-300'
                          : 'bg-rose-950/40 border-rose-500/40 text-rose-300'
                    }`}
                  >
                    {item.status === 'completed'
                      ? 'Done'
                      : item.status === 'sending'
                        ? 'Sending'
                        : 'Failed'}
                  </span>
                </div>

                <p className="text-[11px] text-stone-300 line-clamp-2 whitespace-pre-wrap break-words">
                  {item.message}
                </p>

                <div className="grid grid-cols-3 gap-1.5 text-[10.5px] tabular-nums">
                  <div className="px-2 py-1 rounded-lg bg-emerald-950/25 border border-emerald-500/25 text-emerald-300 text-center">
                    Sent: <b>{item.sentCount}</b>
                  </div>
                  <div className="px-2 py-1 rounded-lg bg-rose-950/25 border border-rose-500/25 text-rose-300 text-center">
                    Failed: <b>{item.failedCount}</b>
                  </div>
                  <div className="px-2 py-1 rounded-lg bg-amber-950/25 border border-amber-500/25 text-amber-300 text-center">
                    Blocked: <b>{item.blockedCount}</b>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
