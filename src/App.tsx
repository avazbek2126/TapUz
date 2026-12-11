import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  Plus,
  Settings,
  Trophy,
  User,
} from 'lucide-react';
import { BottomNav } from './components/BottomNav';
import { CoinStage } from './components/CoinStage';

const AdminPanelSheet = React.lazy(() =>
  import('./components/AdminPanelSheet').then((module) => ({
    default: module.AdminPanelSheet,
  })),
);
import { BrandEmblem, GlowingBoltIcon, GoldCoinIcon } from './components/Icons';
import { Sheets } from './components/Sheets';
import { FriendsTabView, ProfileTabView, TasksTabView } from './components/TabViews';
import {
  ENERGY_REGEN_INTERVAL_MS,
  formatMultiplier,
  formatUzNumber,
  getLevelInfo,
  INITIAL_GAME_STATE,
  TASKS,
} from './data/gameData';
import {
  ApiHttpError,
  applyReferralCode,
  authenticateTelegramUser,
  claimServerDailyRewardApi,
  claimServerTaskRewardApi,
  fetchMyReferrals,
  fetchServerGameState,
  fetchServerLeaderboard,
  fetchSponsorChannels,
  fetchUserDynamicTasks,
  getTelegramWebAppInitData,
  purchaseServerUpgradeApi,
  RealLeaderboardResponse,
  ReferralsMeResponse,
  requestServerFreeRefill,
  RewardRestrictionNotice,
  ServerGameStateResponse,
  submitServerTaps,
  UserDynamicTask,
  UserSponsorChannel,
  verifySponsorChannelSubscription,
} from './services/api';
import { AppSettings, GameState, SheetId, TabId } from './types';
import { playRewardSound, playTapSound } from './utils/sound';

const TAP_BATCH_IDLE_MS = 300;
const TAP_BATCH_MAX_WAIT_MS = 900;
const TAP_BATCH_THRESHOLD = 12;
const TAP_BATCH_MAX_SIZE = 50;
const TAP_RETRY_DELAY_MS = 350;
const VISIBILITY_FOCUS_REFRESH_THROTTLE_MS = 4000;
const TELEGRAM_SCRIPT_WAIT_TIMEOUT_MS = 1500;

function callTelegramWebAppReady(): boolean {
  const tg = (
    window as unknown as {
      Telegram?: { WebApp?: { ready?: () => void; expand?: () => void } };
    }
  ).Telegram?.WebApp;
  if (!tg) return false;
  try {
    tg.ready?.();
    tg.expand?.();
  } catch {
    // ignore
  }
  return true;
}

function isLikelyTelegramWebView(): boolean {
  const win = window as unknown as {
    Telegram?: { WebApp?: unknown };
    TelegramWebviewProxy?: unknown;
    TelegramGameProxy?: unknown;
  };
  if (win.Telegram?.WebApp || win.TelegramWebviewProxy || win.TelegramGameProxy) {
    return true;
  }
  if (typeof navigator !== 'undefined' && /Telegram/i.test(navigator.userAgent)) {
    return true;
  }
  const hash = window.location.hash;
  const search = window.location.search;
  return hash.includes('tgWebApp') || search.includes('tgWebApp');
}

interface ServerTapBase {
  balance: number;
  totalEarned: number;
  totalTaps: number;
  energy: number;
  maxEnergy: number;
  rechargeRate: number;
  tapPower: number;
  energyUpdatedAtMs: number;
}

function generateTapBatchId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tb_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  }
  return `tb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

const UI_PREFS_STORAGE_KEY = 'tapuz_ui_prefs_v1';
const LEGACY_STATE_STORAGE_KEY = 'tapuz_miniapp_state_v1';

function loadUiPreferences(): AppSettings {
  try {
    // Clean up legacy localStorage game state so browser storage is never authoritative
    window.localStorage.removeItem(LEGACY_STATE_STORAGE_KEY);
    const raw = window.localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) return INITIAL_GAME_STATE.settings;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...INITIAL_GAME_STATE.settings,
      ...parsed,
    };
  } catch {
    return INITIAL_GAME_STATE.settings;
  }
}

function createInitialClientState(): GameState {
  return {
    ...INITIAL_GAME_STATE,
    settings: loadUiPreferences(),
  };
}

export default function App() {
  const [state, setState] = useState<GameState>(createInitialClientState);
  const [activeTab, setActiveTab] = useState<TabId>('home');
  const [activeSheet, setActiveSheet] = useState<SheetId>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const prevLevelRef = useRef<number>(1);
  const hydratedFromServerRef = useRef<boolean>(false);

  // Server-signed Bearer tokens kept strictly in memory (never in localStorage/sessionStorage)
  const [userToken, setUserToken] = useState<string | null>(null);
  const userTokenRef = useRef<string | null>(null);
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [isTelegramAdmin, setIsTelegramAdmin] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<'telegram_verified' | 'preview_session' | 'google_linked' | null>(null);
  const [referralData, setReferralData] = useState<ReferralsMeResponse | null>(null);
  const [referralLoading, setReferralLoading] = useState(false);
  const [referralStatsSignal, setReferralStatsSignal] = useState(0);
  const [balanceRefreshSignal, setBalanceRefreshSignal] = useState(0);
  const [sponsorChannels, setSponsorChannels] = useState<UserSponsorChannel[]>([]);
  const [sponsorsLoading, setSponsorsLoading] = useState(false);
  const [verifyingSponsorId, setVerifyingSponsorId] = useState<string | null>(null);
  const [dynamicTasks, setDynamicTasks] = useState<UserDynamicTask[]>([]);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [tasksLoadedOnce, setTasksLoadedOnce] = useState(false);
  const [validReferralCountFromTasks, setValidReferralCountFromTasks] = useState(0);
  const [verifyingTaskId, setVerifyingTaskId] = useState<string | null>(null);
  const [rewardRestriction, setRewardRestriction] = useState<RewardRestrictionNotice | null>(null);
  const [leaderboardMode, setLeaderboardMode] = useState<'monthly' | 'all'>('monthly');
  const [leaderboardData, setLeaderboardData] = useState<RealLeaderboardResponse | null>(null);
  const [leaderboardLoading, setLeaderboardLoading] = useState(false);
  const [leaderboardError, setLeaderboardError] = useState<string | null>(null);
  const leaderboardFetchSeqRef = useRef<number>(0);
  const leaderboardInFlightRef = useRef<{
    mode: 'monthly' | 'all';
    controller: AbortController;
    promise: Promise<void>;
  } | null>(null);
  const activeSheetRef = useRef<SheetId>(activeSheet);
  const leaderboardModeRef = useRef<'monthly' | 'all'>(leaderboardMode);

  // Synchronous server-authoritative base + idempotent micro-batched tap queue
  const serverBaseRef = useRef<ServerTapBase | null>(null);
  const serverClockOffsetMsRef = useRef<number>(0);
  const queuedTapsRef = useRef<number>(0);
  const inFlightBatchRef = useRef<{ batchId: string; count: number } | null>(null);
  const inFlightPromiseRef = useRef<Promise<void> | null>(null);
  const tapFlushTimerRef = useRef<number | null>(null);
  const firstQueuedAtRef = useRef<number | null>(null);
  const mutationEpochRef = useRef<number>(0);
  const stateFetchSeqRef = useRef<number>(0);
  const lastVisibilityRefreshAtRef = useRef<number>(0);
  const upgradeInFlightRef = useRef<boolean>(false);
  const settingsRef = useRef<AppSettings>(state.settings);

  useEffect(() => {
    userTokenRef.current = userToken;
  }, [userToken]);

  useEffect(() => {
    activeSheetRef.current = activeSheet;
  }, [activeSheet]);

  useEffect(() => {
    leaderboardModeRef.current = leaderboardMode;
  }, [leaderboardMode]);

  useEffect(() => {
    settingsRef.current = state.settings;
  }, [state.settings]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) {
      window.clearTimeout(toastTimer.current);
    }
    toastTimer.current = window.setTimeout(() => {
      setToast(null);
    }, 2600);
  }, []);

  const clearTapFlushTimer = useCallback(() => {
    if (tapFlushTimerRef.current !== null) {
      window.clearTimeout(tapFlushTimerRef.current);
      tapFlushTimerRef.current = null;
    }
  }, []);

  const computeCurrentServerRegenEnergy = useCallback((base: ServerTapBase): number => {
    const maxEnergy = Math.max(1, base.maxEnergy);
    const clamped = Math.max(0, Math.min(maxEnergy, base.energy));
    if (clamped >= maxEnergy) return maxEnergy;
    const estimatedServerNowMs = Date.now() - serverClockOffsetMsRef.current;
    const elapsedMs = Math.max(0, estimatedServerNowMs - base.energyUpdatedAtMs);
    const ticks = Math.floor(elapsedMs / ENERGY_REGEN_INTERVAL_MS);
    if (ticks <= 0) return clamped;
    return Math.min(maxEnergy, clamped + ticks * Math.max(1, base.rechargeRate));
  }, []);

  const getOptimisticSnapshot = useCallback(
    (base: ServerTapBase) => {
      const pendingTaps = queuedTapsRef.current + (inFlightBatchRef.current?.count ?? 0);
      const tapPower = Math.max(1, base.tapPower);
      const pendingCoins = pendingTaps * tapPower;
      const regenEnergy = computeCurrentServerRegenEnergy(base);
      const displayEnergy = Math.max(0, regenEnergy - pendingCoins);
      return {
        balance: base.balance + pendingCoins,
        totalEarned: base.totalEarned + pendingCoins,
        totalTaps: base.totalTaps + pendingTaps,
        energy: displayEnergy,
        maxEnergy: base.maxEnergy,
        rechargeRate: base.rechargeRate,
        tapPower,
      };
    },
    [computeCurrentServerRegenEnergy],
  );

  const syncDisplayedFromBase = useCallback(() => {
    const base = serverBaseRef.current;
    if (!base) return;
    const snap = getOptimisticSnapshot(base);
    setState((prev) => {
      if (
        prev.balance === snap.balance &&
        prev.totalEarned === snap.totalEarned &&
        prev.totalTaps === snap.totalTaps &&
        prev.energy === snap.energy &&
        prev.maxEnergy === snap.maxEnergy &&
        prev.rechargeRate === snap.rechargeRate &&
        prev.tapPower === snap.tapPower
      ) {
        return prev;
      }
      return {
        ...prev,
        balance: snap.balance,
        totalEarned: snap.totalEarned,
        totalTaps: snap.totalTaps,
        energy: snap.energy,
        maxEnergy: snap.maxEnergy,
        rechargeRate: snap.rechargeRate,
        tapPower: snap.tapPower,
      };
    });
  }, [getOptimisticSnapshot]);

  const updateClockOffset = useCallback((serverTimeIso?: string) => {
    if (!serverTimeIso) return;
    const parsed = Date.parse(serverTimeIso);
    if (Number.isFinite(parsed)) {
      serverClockOffsetMsRef.current = Date.now() - parsed;
    }
  }, []);

  const reauthenticateSession = useCallback(async (): Promise<string | null> => {
    try {
      const res = await authenticateTelegramUser();
      setUserToken(res.token);
      userTokenRef.current = res.token;
      setAuthMode(res.mode);
      setAuthError(null);
      const verifiedAdmin = Boolean(
        res.mode === 'telegram_verified' &&
          res.user.isAdmin === true &&
          res.user.telegramId === '1011130669',
      );
      setIsTelegramAdmin(verifiedAdmin);
      return res.token;
    } catch {
      return null;
    }
  }, []);

  const applyServerGameState = useCallback(
    (serverState: ServerGameStateResponse, options?: { preserveTapBase?: boolean }) => {
      updateClockOffset(serverState.serverTime);
      setRewardRestriction(serverState.rewardRestriction ?? null);

      if (!hydratedFromServerRef.current) {
        prevLevelRef.current = getLevelInfo(serverState.balance).level;
        hydratedFromServerRef.current = true;
      }

      if (options?.preserveTapBase && serverBaseRef.current) {
        // Keep newer tap balance/energy authoritative while still syncing non-tap metadata
        setState((prev) => ({
          ...prev,
          maxEnergy: serverState.maxEnergy,
          rechargeRate: serverState.rechargeRate,
          tapPower: serverState.tapPower,
          tapPowerLevel: serverState.tapPowerLevel,
          energyLimitLevel: serverState.energyLimitLevel,
          rechargeSpeedLevel: serverState.rechargeSpeedLevel,
          freeRefillsLeft: serverState.freeRefillsLeft,
          dailyStreak: serverState.dailyStreak,
          longestDailyStreak: serverState.longestDailyStreak,
          lastDailyClaimDate: serverState.lastDailyClaimDate,
          completedTasks: serverState.completedTasks,
          claimedSponsors: serverState.claimedSponsors,
          activities: serverState.activities,
        }));
        return;
      }

      const parsedEnergyAt = Date.parse(serverState.energyUpdatedAt);
      const nextBase: ServerTapBase = {
        balance: serverState.balance,
        totalEarned: serverState.totalEarned,
        totalTaps: serverState.totalTaps,
        energy: serverState.energy,
        maxEnergy: serverState.maxEnergy,
        rechargeRate: serverState.rechargeRate,
        tapPower: Math.max(1, serverState.tapPower),
        energyUpdatedAtMs: Number.isFinite(parsedEnergyAt) ? parsedEnergyAt : Date.now(),
      };
      serverBaseRef.current = nextBase;

      const snap = getOptimisticSnapshot(nextBase);
      setState((prev) => ({
        ...prev,
        balance: snap.balance,
        totalEarned: snap.totalEarned,
        totalTaps: snap.totalTaps,
        energy: snap.energy,
        maxEnergy: serverState.maxEnergy,
        rechargeRate: serverState.rechargeRate,
        tapPower: serverState.tapPower,
        tapPowerLevel: serverState.tapPowerLevel,
        energyLimitLevel: serverState.energyLimitLevel,
        rechargeSpeedLevel: serverState.rechargeSpeedLevel,
        freeRefillsLeft: serverState.freeRefillsLeft,
        dailyStreak: serverState.dailyStreak,
        longestDailyStreak: serverState.longestDailyStreak,
        lastDailyClaimDate: serverState.lastDailyClaimDate,
        completedTasks: serverState.completedTasks,
        claimedSponsors: serverState.claimedSponsors,
        activities: serverState.activities,
      }));
    },
    [getOptimisticSnapshot, updateClockOffset],
  );

  const refreshServerGameState = useCallback(
    async (token: string): Promise<boolean> => {
      const fetchSeq = ++stateFetchSeqRef.current;
      const startEpoch = mutationEpochRef.current;
      try {
        let data: ServerGameStateResponse;
        try {
          data = await fetchServerGameState(token);
        } catch (err) {
          if (err instanceof ApiHttpError && err.status === 401) {
            const freshToken = await reauthenticateSession();
            if (!freshToken) throw err;
            data = await fetchServerGameState(freshToken);
          } else {
            throw err;
          }
        }
        // Discard out-of-order responses from older state fetches
        if (fetchSeq < stateFetchSeqRef.current) {
          return true;
        }
        const preserveTapBase =
          mutationEpochRef.current !== startEpoch ||
          inFlightBatchRef.current !== null ||
          queuedTapsRef.current > 0;
        applyServerGameState(data, { preserveTapBase });
        return true;
      } catch {
        // Fallback strictly to last confirmed server base if offline so unconfirmed taps never linger
        syncDisplayedFromBase();
        return false;
      }
    },
    [applyServerGameState, reauthenticateSession, syncDisplayedFromBase],
  );

  const flushPendingTapsRef = useRef<(options?: { keepalive?: boolean }) => Promise<void>>(
    async () => {},
  );

  const scheduleTapFlush = useCallback(
    (delayMs: number) => {
      clearTapFlushTimer();
      tapFlushTimerRef.current = window.setTimeout(() => {
        tapFlushTimerRef.current = null;
        void flushPendingTapsRef.current();
      }, Math.max(0, delayMs));
    },
    [clearTapFlushTimer],
  );

  const flushPendingTaps = useCallback(
    async (options?: { keepalive?: boolean }) => {
      const token = userTokenRef.current;
      if (!token) return;

      // On unload/hide, fire a close-safe keepalive request immediately for any queued taps
      if (options?.keepalive) {
        clearTapFlushTimer();
        if (queuedTapsRef.current <= 0) return;
        const count = Math.min(TAP_BATCH_MAX_SIZE, queuedTapsRef.current);
        queuedTapsRef.current -= count;
        if (queuedTapsRef.current <= 0) {
          firstQueuedAtRef.current = null;
        }
        const batchId = generateTapBatchId();
        void submitServerTaps(token, count, batchId, { keepalive: true }).catch(() => {});
        return;
      }

      if (inFlightBatchRef.current || queuedTapsRef.current <= 0) {
        return;
      }

      clearTapFlushTimer();
      const batchCount = Math.min(TAP_BATCH_MAX_SIZE, queuedTapsRef.current);
      queuedTapsRef.current -= batchCount;
      firstQueuedAtRef.current = queuedTapsRef.current > 0 ? Date.now() : null;

      const batchId = generateTapBatchId();
      inFlightBatchRef.current = { batchId, count: batchCount };
      mutationEpochRef.current += 1;

      const runFlush = async () => {
        try {
          let activeToken = token;
          let reauthed = false;
          let res: Awaited<ReturnType<typeof submitServerTaps>> | null = null;
          let lastErr: unknown = null;

          // Retry transient network/5xx failures (including Cloud SQL scale-to-zero wakeups)
          // and recover from expired 401 sessions using the exact same idempotent batchId
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              res = await submitServerTaps(activeToken, batchCount, batchId);
              lastErr = null;
              break;
            } catch (err) {
              lastErr = err;
              if (err instanceof ApiHttpError && err.status === 401 && !reauthed) {
                reauthed = true;
                const freshToken = await reauthenticateSession();
                if (freshToken) {
                  activeToken = freshToken;
                  continue;
                }
                break;
              }
              const isClientRejection =
                err instanceof ApiHttpError && err.status >= 400 && err.status < 500;
              if (isClientRejection || attempt >= 3) {
                break;
              }
              const retryDelay = attempt === 1 ? TAP_RETRY_DELAY_MS : 900;
              await new Promise((resolve) => window.setTimeout(resolve, retryDelay));
            }
          }

          if (res) {
            inFlightBatchRef.current = null;
            mutationEpochRef.current += 1;
            updateClockOffset(res.serverTime);
            const parsedEnergyAt = Date.parse(res.energyUpdatedAt);
            const prevBase = serverBaseRef.current;
            serverBaseRef.current = {
              balance: res.balance,
              totalEarned: res.totalEarned,
              totalTaps: res.totalTaps,
              energy: res.energy,
              maxEnergy: res.maxEnergy,
              rechargeRate: res.rechargeRate,
              tapPower: Math.max(1, res.tapPower ?? prevBase?.tapPower ?? 1),
              energyUpdatedAtMs: Number.isFinite(parsedEnergyAt) ? parsedEnergyAt : Date.now(),
            };
            syncDisplayedFromBase();
            if (!res.deduplicated && res.coinsEarned > 0) {
              setBalanceRefreshSignal((prev) => prev + 1);
            }
          } else {
            // Reconcile strictly to authoritative server balance & energy after rejection or failed retry
            inFlightBatchRef.current = null;
            queuedTapsRef.current = 0;
            firstQueuedAtRef.current = null;
            mutationEpochRef.current += 1;

            if (lastErr instanceof ApiHttpError && lastErr.status === 400) {
              const d = lastErr.data;
              if (
                typeof d.balance === 'number' &&
                typeof d.energy === 'number' &&
                typeof d.maxEnergy === 'number'
              ) {
                updateClockOffset(typeof d.serverTime === 'string' ? d.serverTime : undefined);
                const parsedAt =
                  typeof d.energyUpdatedAt === 'string' ? Date.parse(d.energyUpdatedAt) : Date.now();
                const prevBase = serverBaseRef.current;
                serverBaseRef.current = {
                  balance: d.balance,
                  totalEarned:
                    typeof d.totalEarned === 'number' ? d.totalEarned : prevBase?.totalEarned ?? d.balance,
                  totalTaps:
                    typeof d.totalTaps === 'number' ? d.totalTaps : prevBase?.totalTaps ?? 0,
                  energy: d.energy,
                  maxEnergy: d.maxEnergy,
                  rechargeRate: prevBase?.rechargeRate ?? 1,
                  tapPower: prevBase?.tapPower ?? 1,
                  energyUpdatedAtMs: Number.isFinite(parsedAt) ? parsedAt : Date.now(),
                };
                syncDisplayedFromBase();
              } else {
                await refreshServerGameState(activeToken);
              }
              showToast(lastErr.message || "Energiya tugadi! Tiklanishini kuting.");
            } else if (lastErr instanceof ApiHttpError && lastErr.status === 403) {
              await refreshServerGameState(activeToken);
              showToast(lastErr.message || "Preview rejimida o'zgarishlar taqiqlangan");
            } else if (lastErr instanceof ApiHttpError && lastErr.status === 429) {
              await refreshServerGameState(activeToken);
              showToast(lastErr.message || 'Juda tez bosish aniqlandi. Biroz kuting.');
            } else {
              await refreshServerGameState(activeToken);
              showToast('Aloqa uzildi — balans server bilan sinxronlandi');
            }
          }
        } finally {
          inFlightBatchRef.current = null;
          inFlightPromiseRef.current = null;

          if (queuedTapsRef.current > 0) {
            const elapsedSinceFirst =
              firstQueuedAtRef.current !== null ? Date.now() - firstQueuedAtRef.current : 0;
            if (
              queuedTapsRef.current >= TAP_BATCH_THRESHOLD ||
              elapsedSinceFirst >= TAP_BATCH_MAX_WAIT_MS
            ) {
              void flushPendingTapsRef.current();
            } else {
              scheduleTapFlush(TAP_BATCH_IDLE_MS);
            }
          }
        }
      };

      const p = runFlush();
      inFlightPromiseRef.current = p;
      await p;
    },
    [
      clearTapFlushTimer,
      reauthenticateSession,
      refreshServerGameState,
      scheduleTapFlush,
      showToast,
      syncDisplayedFromBase,
      updateClockOffset,
    ],
  );

  useEffect(() => {
    flushPendingTapsRef.current = flushPendingTaps;
  }, [flushPendingTaps]);

  const drainAllPendingTaps = useCallback(async () => {
    clearTapFlushTimer();
    let safety = 0;
    while ((inFlightPromiseRef.current || queuedTapsRef.current > 0) && safety < 20) {
      safety += 1;
      if (inFlightPromiseRef.current) {
        await inFlightPromiseRef.current;
      }
      if (queuedTapsRef.current > 0) {
        await flushPendingTaps();
      }
    }
  }, [clearTapFlushTimer, flushPendingTaps]);

  const refreshServerReferrals = useCallback(async (token: string) => {
    setReferralLoading(true);
    try {
      const data = await fetchMyReferrals(token);
      setReferralData(data);
      setReferralStatsSignal((prev) => prev + 1);
    } catch {
      // Keep UI responsive if server temporarily unreachable
    } finally {
      setReferralLoading(false);
    }
  }, []);

  const refreshSponsorChannels = useCallback(async (token: string) => {
    setSponsorsLoading(true);
    try {
      const data = await fetchSponsorChannels(token);
      setSponsorChannels(data.channels);
    } catch {
      // Keep UI responsive if server temporarily unreachable
    } finally {
      setSponsorsLoading(false);
    }
  }, []);

  const refreshDynamicTasks = useCallback(async (token: string) => {
    setTasksLoading(true);
    try {
      const data = await fetchUserDynamicTasks(token);
      setDynamicTasks(data.tasks);
      setValidReferralCountFromTasks(data.validReferralCount ?? 0);
      setTasksLoadedOnce(true);
    } catch {
      // Keep UI responsive if server temporarily unreachable
    } finally {
      setTasksLoading(false);
    }
  }, []);

  const refreshLeaderboard = useCallback(
    async (mode: 'monthly' | 'all', options?: { token?: string | null }) => {
      // Prevent duplicate simultaneous requests for the same mode while allowing mode switches to supersede
      const activeRequest = leaderboardInFlightRef.current;
      if (activeRequest) {
        if (activeRequest.mode === mode) {
          return activeRequest.promise;
        }
        activeRequest.controller.abort();
      }

      const controller = new AbortController();
      const seq = ++leaderboardFetchSeqRef.current;

      const run = async () => {
        setLeaderboardLoading(true);
        setLeaderboardError(null);
        try {
          let activeToken = options?.token ?? userTokenRef.current;
          if (!activeToken) {
            activeToken = await reauthenticateSession();
          }
          if (!activeToken) {
            throw new Error("Telegram sessiyasi tasdiqlanmadi. Qayta urinib ko'ring.");
          }

          try {
            await drainAllPendingTaps();
          } catch {
            // Do not block leaderboard refresh if draining queued taps fails
          }

          if (controller.signal.aborted || seq !== leaderboardFetchSeqRef.current) return;

          let data: RealLeaderboardResponse;
          try {
            data = await fetchServerLeaderboard(activeToken, mode, {
              signal: controller.signal,
            });
          } catch (err) {
            if (err instanceof ApiHttpError && err.status === 401) {
              const freshToken = await reauthenticateSession();
              if (!freshToken) throw err;
              activeToken = freshToken;
              data = await fetchServerLeaderboard(freshToken, mode, {
                signal: controller.signal,
              });
            } else {
              throw err;
            }
          }

          if (controller.signal.aborted || seq !== leaderboardFetchSeqRef.current) return;
          setLeaderboardData(data);

          if (
            activeToken &&
            queuedTapsRef.current === 0 &&
            inFlightBatchRef.current === null
          ) {
            void refreshServerGameState(activeToken);
          }
        } catch (err) {
          const isAbortError =
            controller.signal.aborted ||
            (err instanceof DOMException && err.name === 'AbortError');
          if (isAbortError || seq !== leaderboardFetchSeqRef.current) return;
          setLeaderboardError(
            err instanceof Error ? err.message : 'Reyting jadvalini yuklashda xatolik yuz berdi',
          );
        } finally {
          if (leaderboardInFlightRef.current?.controller === controller) {
            leaderboardInFlightRef.current = null;
          }
          if (seq === leaderboardFetchSeqRef.current) {
            setLeaderboardLoading(false);
          }
        }
      };

      const promise = run();
      leaderboardInFlightRef.current = { mode, controller, promise };
      return promise;
    },
    [drainAllPendingTaps, reauthenticateSession, refreshServerGameState],
  );

  // Verify Telegram WebApp initData on the backend server at startup
  useEffect(() => {
    let cancelled = false;
    const cleanupTasks: Array<() => void> = [];

    const runAuth = async () => {
      const tgScriptEl = document.querySelector<HTMLScriptElement>(
        'script[src*="telegram-web-app.js"]',
      );

      let resolvedInitData = getTelegramWebAppInitData();

      if (resolvedInitData.length > 0) {
        // Signed tgWebAppData is already available synchronously (0 ms wait).
        // If deferred telegram-web-app.js hasn't executed yet, call ready()/expand() once it loads.
        if (!callTelegramWebAppReady() && tgScriptEl) {
          const onReadyLoad = () => {
            callTelegramWebAppReady();
          };
          tgScriptEl.addEventListener('load', onReadyLoad, { once: true });
          cleanupTasks.push(() => tgScriptEl.removeEventListener('load', onReadyLoad));
        }
      } else if (
        !(window as unknown as { Telegram?: { WebApp?: unknown } }).Telegram?.WebApp &&
        tgScriptEl &&
        isLikelyTelegramWebView()
      ) {
        // Inside Telegram WebView without immediate hash/sessionStorage initData:
        // wait safely for deferred Telegram WebApp SDK initialization before login.
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            tgScriptEl.removeEventListener('load', finish);
            tgScriptEl.removeEventListener('error', finish);
            resolve();
          };
          const timer = window.setTimeout(finish, TELEGRAM_SCRIPT_WAIT_TIMEOUT_MS);
          tgScriptEl.addEventListener('load', finish, { once: true });
          tgScriptEl.addEventListener('error', finish, { once: true });
          cleanupTasks.push(finish);
        });
        if (cancelled) return;
        resolvedInitData = getTelegramWebAppInitData();
      } else {
        callTelegramWebAppReady();
      }
      if (cancelled) return;

      try {
        const res = await authenticateTelegramUser(resolvedInitData);
        if (cancelled) return;
        setUserToken(res.token);
        userTokenRef.current = res.token;
        setAuthMode(res.mode);
        setAuthError(null);
        const verifiedAdmin = Boolean(
          res.mode === 'telegram_verified' &&
            res.user.isAdmin === true &&
            res.user.telegramId === '1011130669',
        );
        setIsTelegramAdmin(verifiedAdmin);
        setRewardRestriction(res.user.rewardRestriction ?? null);

        // Immediately hydrate authoritative PostgreSQL base & clock offset from auth response
        if (res.gameState) {
          setState((prev) => ({
            ...prev,
            userName: res.user.firstName || prev.userName,
          }));
          applyServerGameState(res.gameState);
        } else {
          updateClockOffset(res.user.serverTime);
          const parsedAuthEnergyAt = res.user.energyUpdatedAt
            ? Date.parse(res.user.energyUpdatedAt)
            : Date.now();
          const initialBase: ServerTapBase = {
            balance: res.user.balance,
            totalEarned: res.user.totalEarned ?? res.user.balance,
            totalTaps: res.user.totalTaps ?? 0,
            energy: res.user.energy ?? INITIAL_GAME_STATE.energy,
            maxEnergy: res.user.maxEnergy ?? INITIAL_GAME_STATE.maxEnergy,
            rechargeRate: res.user.rechargeRate ?? INITIAL_GAME_STATE.rechargeRate,
            tapPower: Math.max(1, res.user.tapPower ?? INITIAL_GAME_STATE.tapPower),
            energyUpdatedAtMs: Number.isFinite(parsedAuthEnergyAt) ? parsedAuthEnergyAt : Date.now(),
          };
          serverBaseRef.current = initialBase;

          prevLevelRef.current = getLevelInfo(res.user.balance).level;
          setState((prev) => ({
            ...prev,
            userName: res.user.firstName || prev.userName,
            balance: initialBase.balance,
            totalEarned: initialBase.totalEarned,
            totalTaps: initialBase.totalTaps,
            energy: initialBase.energy,
            maxEnergy: initialBase.maxEnergy,
            rechargeRate: initialBase.rechargeRate,
            tapPower: initialBase.tapPower,
          }));
        }

        // Immediately populate permanent PostgreSQL referral link before full list loads
        setReferralData((prev) => ({
          referralCode: res.user.referralCode,
          referralLink: res.user.referralLink,
          isTelegramVerified: res.user.isTelegramVerified,
          isAdmin: verifiedAdmin,
          referralEarnings: res.user.referralEarnings,
          validReferralCount: prev?.validReferralCount ?? 0,
          totalReferralCount: prev?.totalReferralCount ?? 0,
          referredBy: prev?.referredBy ?? null,
          referrals: prev?.referrals ?? [],
        }));

        if (res.isNewUser) {
          showToast("Xush kelibsiz! +2,500 TapCoin boshlang'ich bonus berildi!");
        } else if (res.referralAssigned) {
          showToast(`${res.referralAssigned.referrerName} orqali qo'shildingiz!`);
        }

        lastVisibilityRefreshAtRef.current = Date.now();
        if (!res.gameState) {
          refreshServerGameState(res.token);
        }
        refreshSponsorChannels(res.token);
        refreshDynamicTasks(res.token);
      } catch (err) {
        if (cancelled) return;
        setAuthError(
          err instanceof Error ? err.message : 'Telegram avtorizatsiyasi talab qilinadi',
        );
      }
    };

    runAuth();
    return () => {
      cancelled = true;
      for (const cleanup of cleanupTasks) {
        cleanup();
      }
    };
  }, [
    applyServerGameState,
    refreshDynamicTasks,
    refreshServerGameState,
    refreshSponsorChannels,
    showToast,
    updateClockOffset,
  ]);

  // Persist ONLY UI preferences (sound, haptics, animations) — NEVER balance or energy
  useEffect(() => {
    try {
      window.localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(state.settings));
    } catch {
      // Ignore storage quota errors
    }
  }, [state.settings]);

  // Sync offline regenerated energy from PostgreSQL & flush queued taps safely on hide/reload
  useEffect(() => {
    const handleVisibilityOrFocus = () => {
      const token = userTokenRef.current;
      if (!token) return;
      if (document.visibilityState === 'hidden') {
        void flushPendingTaps({ keepalive: true });
        return;
      }
      if (queuedTapsRef.current > 0) {
        void flushPendingTaps();
        return;
      }

      // Deduplicate rapid focus + visibilitychange bursts into a single refresh cycle
      const now = Date.now();
      if (now - lastVisibilityRefreshAtRef.current < VISIBILITY_FOCUS_REFRESH_THROTTLE_MS) {
        return;
      }
      lastVisibilityRefreshAtRef.current = now;

      if (!inFlightBatchRef.current) {
        void refreshServerGameState(token);
        void refreshDynamicTasks(token);
      }
      if (activeSheetRef.current === 'leaderboard') {
        void refreshLeaderboard(leaderboardModeRef.current, { token });
      }
    };

    const handlePageHide = () => {
      void flushPendingTaps({ keepalive: true });
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('pagehide', handlePageHide);
      clearTapFlushTimer();
    };
  }, [
    clearTapFlushTimer,
    flushPendingTaps,
    refreshDynamicTasks,
    refreshLeaderboard,
    refreshServerGameState,
  ]);

  // Refresh dynamic tasks whenever the user switches to the Tasks tab, and referrals on Friends tab
  useEffect(() => {
    if (!userToken) return;
    if (activeTab === 'tasks') {
      void refreshDynamicTasks(userToken);
      void refreshSponsorChannels(userToken);
    } else if (activeTab === 'friends' && authMode !== 'preview_session') {
      void refreshServerReferrals(userToken);
    }
  }, [activeTab, authMode, refreshDynamicTasks, refreshServerReferrals, refreshSponsorChannels, userToken]);

  const hasUserToken = Boolean(userToken);

  // Fetch real PostgreSQL leaderboard whenever the Leaderboard sheet opens or mode changes
  useEffect(() => {
    if (activeSheet === 'leaderboard' && hasUserToken) {
      void refreshLeaderboard(leaderboardMode, { token: userTokenRef.current });
    }
  }, [activeSheet, hasUserToken, leaderboardMode, refreshLeaderboard]);

  // Visual energy regeneration ticker synced strictly to server energyUpdatedAt (NEVER modifies coins).
  // Authoritative offline & online energy is always calculated from PostgreSQL timestamps on the server.
  useEffect(() => {
    const interval = window.setInterval(() => {
      const base = serverBaseRef.current;
      if (!base) return;
      const snap = getOptimisticSnapshot(base);
      setState((prev) => {
        if (prev.energy === snap.energy) return prev;
        return {
          ...prev,
          energy: snap.energy,
        };
      });
    }, 500);
    return () => window.clearInterval(interval);
  }, [getOptimisticSnapshot]);

  // Level-up celebration check (only after server state hydration)
  useEffect(() => {
    if (!hydratedFromServerRef.current) return;
    const currentLevel = getLevelInfo(state.balance).level;
    if (currentLevel > prevLevelRef.current) {
      const info = getLevelInfo(state.balance);
      if (settingsRef.current.sound) playRewardSound();
      showToast(`Tabriklaymiz! ${info.level}-darajaga (${info.name}) ko'tarildingiz!`);
    }
    prevLevelRef.current = currentLevel;
  }, [state.balance, showToast]);

  const handleCoinTap = useCallback((): boolean => {
    const base = serverBaseRef.current;
    if (!userTokenRef.current || !base) {
      showToast('Avtorizatsiya kutilmoqda...');
      return false;
    }

    // Synchronous energy check (avoids React 19 deferred setState updater race)
    const currentSnap = getOptimisticSnapshot(base);
    if (currentSnap.energy < base.tapPower) {
      showToast("Energiya tugadi! Tiklanishini kuting yoki + tugmasini bosing.");
      return false;
    }

    const nowMs = Date.now();
    if (queuedTapsRef.current === 0) {
      firstQueuedAtRef.current = nowMs;
    }
    queuedTapsRef.current += 1;

    // Immediately update displayed balance, totalEarned, totalTaps, and energy
    syncDisplayedFromBase();

    if (settingsRef.current.sound) playTapSound();
    if (settingsRef.current.haptics && navigator.vibrate) {
      navigator.vibrate(10);
    }

    // Smart micro-batching: flush every 12 taps, 900ms max-wait during continuous bursts, or 300ms pause
    const elapsedSinceFirst =
      firstQueuedAtRef.current !== null ? nowMs - firstQueuedAtRef.current : 0;
    if (
      queuedTapsRef.current >= TAP_BATCH_THRESHOLD ||
      elapsedSinceFirst >= TAP_BATCH_MAX_WAIT_MS
    ) {
      clearTapFlushTimer();
      void flushPendingTaps();
    } else {
      const remainingMaxWait = Math.max(0, TAP_BATCH_MAX_WAIT_MS - elapsedSinceFirst);
      scheduleTapFlush(Math.min(TAP_BATCH_IDLE_MS, remainingMaxWait));
    }

    return true;
  }, [
    clearTapFlushTimer,
    flushPendingTaps,
    getOptimisticSnapshot,
    scheduleTapFlush,
    showToast,
    syncDisplayedFromBase,
  ]);

  const handleClaimDaily = async () => {
    if (!userToken) {
      showToast('Server avtorizatsiyasi kutilmoqda');
      return;
    }
    await drainAllPendingTaps();
    try {
      const res = await claimServerDailyRewardApi(userToken);
      mutationEpochRef.current += 1;
      if (serverBaseRef.current) {
        serverBaseRef.current = {
          ...serverBaseRef.current,
          balance: res.balance,
          totalEarned: res.totalEarned,
        };
      }
      setState((prev) => ({
        ...prev,
        balance: res.balance,
        totalEarned: res.totalEarned,
        dailyStreak: res.streak,
        longestDailyStreak: res.longestStreak,
        lastDailyClaimDate: res.lastDailyClaimDate,
        activities: [
          {
            id: `act_${Date.now()}`,
            title: `${res.streak}-kunlik mukofot (${formatMultiplier(res.multiplier)})`,
            amount: res.rewardAmount,
            time: 'Hozirgina',
            type: 'earn',
          },
          ...prev.activities.slice(0, 19),
        ],
      }));
      setBalanceRefreshSignal((prev) => prev + 1);
      if (state.settings.sound) playRewardSound();
      showToast(
        `${res.streak}-kun (${formatMultiplier(res.multiplier)}): +${formatUzNumber(res.rewardAmount)} TapCoin olindi!`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Kunlik mukofotni olishda xatolik');
      void refreshServerGameState(userToken);
    }
  };

  const handleCompleteTask = async (
    task: UserDynamicTask,
    options?: { proofNote?: string; verificationCode?: string },
  ): Promise<{ ok: boolean; pendingApproval?: boolean; message?: string }> => {
    if (!userToken || task.isCompleted || verifyingTaskId) {
      return { ok: false };
    }
    setVerifyingTaskId(task.id);
    // Drain all queued & in-flight taps first so tap-milestone tasks see exact PostgreSQL totalTaps
    await drainAllPendingTaps();
    try {
      const res = await claimServerTaskRewardApi(userToken, task.id, options);
      if (res.pendingApproval) {
        setDynamicTasks((prev) =>
          prev.map((item) =>
            item.id === res.taskId
              ? {
                  ...item,
                  submissionStatus: 'pending',
                  submissionAdminNote: null,
                }
              : item,
          ),
        );
        showToast(res.message);
        return { ok: true, pendingApproval: true, message: res.message };
      }

      mutationEpochRef.current += 1;
      if (serverBaseRef.current) {
        serverBaseRef.current = {
          ...serverBaseRef.current,
          balance: res.balance,
          totalEarned: res.totalEarned,
        };
      }
      setState((prev) => ({
        ...prev,
        balance: res.balance,
        totalEarned: res.totalEarned,
        completedTasks: Array.from(new Set([...prev.completedTasks, res.taskId])),
        activities: [
          {
            id: `act_${Date.now()}`,
            title: `Vazifa: ${res.title}`,
            amount: res.rewardAmount,
            time: 'Hozirgina',
            type: 'earn',
          },
          ...prev.activities.slice(0, 19),
        ],
      }));
      setDynamicTasks((prev) =>
        prev.map((item) =>
          item.id === res.taskId
            ? {
                ...item,
                isCompleted: true,
                submissionStatus: 'approved',
                claimedAt: new Date().toISOString(),
              }
            : item,
        ),
      );
      setBalanceRefreshSignal((prev) => prev + 1);
      if (state.settings.sound) playRewardSound();
      const successMsg = `+${formatUzNumber(res.rewardAmount)} TapCoin hisobingizga qo'shildi!`;
      showToast(successMsg);
      return { ok: true, message: successMsg };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Vazifa mukofotini olishda xatolik';
      showToast(message);
      void refreshDynamicTasks(userToken);
      void refreshServerGameState(userToken);
      return { ok: false, message };
    } finally {
      setVerifyingTaskId(null);
    }
  };

  const handleVerifySponsor = useCallback(
    async (channel: UserSponsorChannel) => {
      if (!userToken) {
        showToast("Avtorizatsiya kutilmoqda. Ilovani @tapcoin_app_bot orqali oching.");
        return;
      }
      if (channel.isClaimed || verifyingSponsorId) return;

      setVerifyingSponsorId(channel.id);
      try {
        const res = await verifySponsorChannelSubscription(userToken, channel.id);
        mutationEpochRef.current += 1;
        if (serverBaseRef.current) {
          serverBaseRef.current = {
            ...serverBaseRef.current,
            balance: res.newBalance,
            totalEarned: res.newTotalEarned,
          };
        }
        setState((prev) => ({
          ...prev,
          balance: res.newBalance,
          totalEarned: res.newTotalEarned,
          claimedSponsors: Array.from(new Set([...prev.claimedSponsors, res.channelId])),
          activities: [
            {
              id: `act_${Date.now()}`,
              title: `Homiy kanal: ${res.channelTitle}`,
              amount: res.rewardAmount,
              time: 'Hozirgina',
              type: 'earn',
            },
            ...prev.activities.slice(0, 19),
          ],
        }));
        setBalanceRefreshSignal((prev) => prev + 1);
        if (state.settings.sound) playRewardSound();
        setSponsorChannels((prev) =>
          prev.map((c) =>
            c.id === res.channelId ? { ...c, isClaimed: true, claimedAt: res.claimedAt } : c,
          ),
        );
        showToast(
          `Obuna tasdiqlandi! ${res.channelTitle} uchun +${formatUzNumber(res.rewardAmount)} TapCoin berildi!`,
        );
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Obunani tekshirishda xatolik yuz berdi";
        showToast(message);
        if (message.includes('allaqachon olingan')) {
          refreshSponsorChannels(userToken);
        }
      } finally {
        setVerifyingSponsorId(null);
      }
    },
    [refreshSponsorChannels, showToast, state.settings.sound, userToken, verifyingSponsorId],
  );

  const handleUseFreeRefill = async () => {
    if (!userToken || state.freeRefillsLeft <= 0 || state.energy >= state.maxEnergy) return;
    await drainAllPendingTaps();
    try {
      const res = await requestServerFreeRefill(userToken);
      mutationEpochRef.current += 1;
      updateClockOffset(res.serverTime);
      const parsedAt = Date.parse(res.energyUpdatedAt);
      if (serverBaseRef.current) {
        serverBaseRef.current = {
          ...serverBaseRef.current,
          energy: res.energy,
          maxEnergy: res.maxEnergy,
          energyUpdatedAtMs: Number.isFinite(parsedAt) ? parsedAt : Date.now(),
        };
      }
      setState((prev) => ({
        ...prev,
        energy: res.energy,
        maxEnergy: res.maxEnergy,
        freeRefillsLeft: res.freeRefillsLeft,
      }));
      if (state.settings.sound) playRewardSound();
      showToast("Energiya 100% ga to'ldirildi!");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Energiyani to'ldirishda xatolik");
      void refreshServerGameState(userToken);
    }
  };

  const runServerUpgrade = async (
    upgradeType: 'tap_power' | 'energy_limit' | 'recharge_speed',
    successMessage: (res: Awaited<ReturnType<typeof purchaseServerUpgradeApi>>) => string,
    activityTitle: (res: Awaited<ReturnType<typeof purchaseServerUpgradeApi>>) => string,
  ) => {
    if (!userToken) {
      showToast('Server avtorizatsiyasi kutilmoqda');
      return;
    }
    if (upgradeInFlightRef.current) {
      return;
    }
    upgradeInFlightRef.current = true;
    const expectedLevel =
      upgradeType === 'tap_power'
        ? state.tapPowerLevel
        : upgradeType === 'energy_limit'
          ? state.energyLimitLevel
          : state.rechargeSpeedLevel;
    const idempotencyKey = `upg_${upgradeType}_${expectedLevel}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      await drainAllPendingTaps();
      const res = await purchaseServerUpgradeApi(userToken, upgradeType, {
        expectedLevel,
        idempotencyKey,
      });
      mutationEpochRef.current += 1;
      updateClockOffset(res.serverTime);
      const parsedAt = Date.parse(res.energyUpdatedAt);
      if (serverBaseRef.current) {
        serverBaseRef.current = {
          ...serverBaseRef.current,
          balance: res.balance,
          tapPower: res.tapPower,
          energy: res.energy,
          maxEnergy: res.maxEnergy,
          rechargeRate: res.rechargeRate,
          energyUpdatedAtMs: Number.isFinite(parsedAt) ? parsedAt : Date.now(),
        };
      }
      setState((prev) => ({
        ...prev,
        balance: res.balance,
        tapPower: res.tapPower,
        tapPowerLevel: res.tapPowerLevel,
        energy: res.energy,
        maxEnergy: res.maxEnergy,
        energyLimitLevel: res.energyLimitLevel,
        rechargeRate: res.rechargeRate,
        rechargeSpeedLevel: res.rechargeSpeedLevel,
        activities: [
          {
            id: `act_${Date.now()}`,
            title: activityTitle(res),
            amount: res.cost,
            time: 'Hozirgina',
            type: 'spend',
          },
          ...prev.activities.slice(0, 19),
        ],
      }));
      setBalanceRefreshSignal((prev) => prev + 1);
      if (state.settings.sound) playRewardSound();
      showToast(successMessage(res));
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Kuchaytirishda xatolik');
      void refreshServerGameState(userToken);
    } finally {
      upgradeInFlightRef.current = false;
    }
  };

  const handleUpgradeTapPower = (_cost: number) => {
    void runServerUpgrade(
      'tap_power',
      (res) => `Bosish kuchi +${res.tapPower} TapCoin ga oshirildi!`,
      (res) => `Bosish kuchi (${res.tapPowerLevel}-daraja)`,
    );
  };

  const handleUpgradeEnergyLimit = (_cost: number) => {
    void runServerUpgrade(
      'energy_limit',
      (res) => `Maksimal energiya ${res.maxEnergy} ga oshirildi!`,
      (res) => `Energiya sig'imi (${res.maxEnergy})`,
    );
  };

  const handleUpgradeRechargeSpeed = (_cost: number) => {
    void runServerUpgrade(
      'recharge_speed',
      () => 'Energiya tiklanish tezligi oshirildi!',
      (res) => `Tiklanish tezligi (${res.rechargeSpeedLevel}-daraja)`,
    );
  };

  const handleApplyReferralCode = async (
    code: string,
  ): Promise<{ ok: boolean; message: string }> => {
    if (!userToken) {
      return { ok: false, message: 'Server avtorizatsiyasi kutilmoqda' };
    }
    try {
      const res = await applyReferralCode(userToken, code);
      await Promise.all([refreshServerReferrals(userToken), refreshServerGameState(userToken)]);
      setBalanceRefreshSignal((prev) => prev + 1);
      const msg = `${res.referrerName} referaliga muvaffaqiyatli biriktirildingiz!`;
      showToast(msg);
      return { ok: true, message: msg };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Referal kodini tasdiqlab bo'lmadi";
      showToast(message);
      return { ok: false, message };
    }
  };

  const handleToggleSetting = (key: keyof AppSettings) => {
    setState((prev) => ({
      ...prev,
      settings: {
        ...prev.settings,
        [key]: !prev.settings[key],
      },
    }));
  };

  const handleUpdateName = (name: string) => {
    setState((prev) => ({ ...prev, userName: name }));
    showToast('Profil nomi yangilandi');
  };

  const levelInfo = getLevelInfo(state.balance);
  const nextLevelTarget = levelInfo.nextCoins ?? levelInfo.minCoins;
  const remainingToNext = levelInfo.nextCoins
    ? Math.max(0, levelInfo.nextCoins - state.balance)
    : 0;
  const levelProgressPct = levelInfo.nextCoins
    ? Math.min(100, Math.max(4, Math.round((state.balance / levelInfo.nextCoins) * 100)))
    : 100;
  const energyPct = Math.min(100, Math.max(0, Math.round((state.energy / state.maxEnergy) * 100)));
  const pendingTasksCount = tasksLoadedOnce
    ? dynamicTasks.filter((t) => !t.isCompleted && t.submissionStatus !== 'pending').length
    : TASKS.filter((t) => !state.completedTasks.includes(t.id)).length;
  const effectiveValidReferralCount = Math.max(
    referralData?.validReferralCount ?? 0,
    validReferralCountFromTasks,
  );

  return (
    <div
      className="min-h-[100dvh] w-full flex justify-center bg-[#040303] text-white"
      style={{
        backgroundImage:
          'radial-gradient(circle at 50% 25%, rgba(160, 68, 6, 0.14) 0%, rgba(5, 4, 4, 1) 60%)',
      }}
    >
      {/* Mobile Telegram Mini App Shell */}
      <div className="relative w-full max-w-[430px] min-h-[100dvh] flex flex-col bg-[#050404] sm:border-x sm:border-amber-500/15 sm:shadow-[0_0_80px_rgba(255,115,0,0.12)] overflow-x-clip">
        {/* Top Toast Banner */}
        {toast && (
          <div
            role="status"
            aria-live="polite"
            className="fixed top-3 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-2rem)] max-w-[396px] px-4 py-2.5 rounded-2xl bg-[#160D07]/95 border border-amber-400/65 shadow-[0_8px_28px_rgba(255,120,0,0.35)] text-center text-xs font-semibold text-amber-200 backdrop-blur-md"
          >
            {toast}
          </div>
        )}

        {/* TOP HEADER (Matches reference image exactly) */}
        <header className="relative z-20 flex items-center justify-between px-4 pt-3.5 pb-2.5">
          <button
            type="button"
            onClick={() => setActiveTab('home')}
            className="flex items-center gap-3 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 rounded-full pr-2"
          >
            <BrandEmblem size={46} />
            <div className="leading-none">
              <h1 className="font-display text-[25px] font-bold tracking-tight leading-none">
                <span className="text-white">Tap</span>
                <span className="text-[#FF9514]">Uz</span>
              </h1>
              <p className="text-[11px] text-stone-300/85 mt-1 tracking-tight whitespace-nowrap">
                Bosing • Ishlang • O&apos;sing
              </p>
            </div>
          </button>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setActiveSheet('leaderboard')}
              aria-label="Reyting jadvali"
              className="w-[44px] h-[44px] rounded-full flex items-center justify-center bg-[#120B07] cursor-pointer active:scale-95 transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
              style={{
                border: '1.25px solid rgba(255, 148, 28, 0.72)',
                boxShadow:
                  '0 0 14px rgba(255, 120, 0, 0.28), inset 0 1px 1px rgba(255, 210, 120, 0.2)',
              }}
            >
              <Trophy className="w-[20px] h-[20px] text-amber-400 drop-shadow-[0_0_6px_rgba(255,155,20,0.75)]" />
            </button>

            <button
              type="button"
              onClick={() => setActiveSheet('settings')}
              aria-label="Sozlamalar"
              className="w-[44px] h-[44px] rounded-full flex items-center justify-center bg-[#110D0B] cursor-pointer active:scale-95 transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
              style={{
                border: '1.25px solid rgba(196, 178, 162, 0.45)',
                boxShadow:
                  '0 0 12px rgba(255, 150, 50, 0.14), inset 0 1px 1px rgba(255, 255, 255, 0.16)',
              }}
            >
              <Settings className="w-[20px] h-[20px] text-stone-200" />
            </button>
          </div>
        </header>

        {/* MAIN CONTENT AREA */}
        <main className="flex-1 flex flex-col justify-between pb-1">
          {activeTab === 'home' && (
            <div className="flex-1 flex flex-col justify-between">
              {/* Top 2 Stat Cards: Balance & Energy */}
              <div className="px-4 pt-1 grid grid-cols-2 gap-3 relative z-20">
                {/* Balance Card */}
                <button
                  type="button"
                  onClick={() => setActiveSheet('balance')}
                  className="tapuz-card tapuz-card-left rounded-[19px] px-2.5 py-2.5 flex items-center justify-between text-left cursor-pointer min-h-[68px]"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <GoldCoinIcon size={38} />
                    <div className="min-w-0">
                      <div className="text-[10.5px] font-medium text-stone-200/90 leading-tight truncate">
                        TapCoin Balansi
                      </div>
                      <div className="flex items-center gap-1 mt-0.5">
                        <span className="font-display text-[18px] font-bold text-white tabular-nums tracking-tight leading-none">
                          {formatUzNumber(state.balance)}
                        </span>
                        <GoldCoinIcon size={16} />
                      </div>
                    </div>
                  </div>
                  <ChevronRight className="w-3.5 h-3.5 text-stone-500 shrink-0 -mr-0.5" />
                </button>

                {/* Energy Card */}
                <div className="tapuz-card tapuz-card-right rounded-[19px] px-3 py-2.5 flex flex-col justify-between min-h-[68px]">
                  <div className="flex items-center justify-between gap-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <GlowingBoltIcon size={22} />
                      <div className="min-w-0">
                        <div className="text-[10.5px] font-medium text-stone-200/90 leading-tight">
                          Energiya
                        </div>
                        <div className="font-display text-[15px] font-bold leading-tight tabular-nums whitespace-nowrap">
                          <span className="text-white">{state.energy}</span>
                          <span className="text-stone-400 font-semibold"> / {state.maxEnergy}</span>
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => setActiveSheet('boosts')}
                      aria-label="Energiyani kuchaytirish"
                      className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer active:scale-90 transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                      style={{
                        background: 'rgba(30, 16, 6, 0.9)',
                        border: '1.25px solid rgba(255, 148, 25, 0.85)',
                        boxShadow: '0 0 10px rgba(255, 122, 0, 0.45)',
                      }}
                    >
                      <Plus className="w-4 h-4 text-amber-400" strokeWidth={2.5} />
                    </button>
                  </div>

                  {/* Energy glowing horizontal bar */}
                  <div className="mt-2 h-[6px] w-full rounded-full bg-stone-800/95 overflow-hidden">
                    <div
                      className="h-full gold-progress-fill rounded-full transition-[width] duration-100"
                      style={{ width: `${energyPct}%` }}
                    />
                  </div>
                </div>
              </div>

              {/* HERO 3D INTERACTIVE COIN STAGE */}
              <CoinStage
                tapPower={state.tapPower}
                isLowEnergy={state.energy < state.tapPower}
                animationsEnabled={state.settings.animations}
                onTap={handleCoinTap}
              />

              {/* LOWER CARDS SECTION (Compact, clean spacing below enlarged coin) */}
              <div className="px-4 space-y-2.5 pt-1 pb-2 relative z-20">
                {/* Split Dual Card: Leaderboard | My Profile */}
                <div className="tapuz-card-wide rounded-[18px] flex items-center overflow-hidden min-h-[60px]">
                  <button
                    type="button"
                    onClick={() => setActiveSheet('leaderboard')}
                    className="flex-[1.22] px-3.5 py-3 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-amber-500/5 active:bg-amber-500/10 transition-colors min-w-0"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Trophy
                        className="w-7 h-7 text-amber-400 shrink-0"
                        style={{ filter: 'drop-shadow(0 0 8px rgba(255,145,0,0.65))' }}
                      />
                      <div className="min-w-0">
                        <div className="text-[14px] font-semibold text-white leading-tight">
                          Reyting
                        </div>
                        <div className="text-[10.5px] text-stone-400 leading-tight mt-0.5 truncate">
                          Oyning eng yaxshilari
                        </div>
                      </div>
                    </div>
                    <ChevronRight className="w-3.5 h-3.5 text-stone-500 shrink-0" />
                  </button>

                  <div className="w-px h-9 bg-stone-700/55 shrink-0" aria-hidden="true" />

                  <button
                    type="button"
                    onClick={() => setActiveTab('profile')}
                    className="flex-1 px-3 py-3 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-amber-500/5 active:bg-amber-500/10 transition-colors min-w-0"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-9 h-9 rounded-full bg-stone-800/90 border border-stone-500/60 flex items-center justify-center shrink-0">
                        <User className="w-5 h-5 text-stone-300" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold text-white leading-tight truncate">
                          Profilim
                        </div>
                        <div className="text-[11px] font-semibold text-amber-400 leading-tight mt-0.5 whitespace-nowrap">
                          {levelInfo.level}-daraja
                        </div>
                      </div>
                    </div>
                    <ChevronRight className="w-3.5 h-3.5 text-stone-500 shrink-0" />
                  </button>
                </div>

                {/* Next Level Progress Card */}
                <button
                  type="button"
                  onClick={() => setActiveTab('profile')}
                  className="w-full tapuz-card-subtle rounded-[18px] px-3.5 py-2.5 flex items-center justify-between gap-3 text-left cursor-pointer hover:border-amber-500/45 transition-colors min-h-[58px]"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <GlowingBoltIcon size={20} />
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-semibold text-white leading-tight">
                        Keyingi daraja
                      </div>
                      <div className="text-[10.5px] text-stone-400 leading-tight mt-0.5 truncate tabular-nums">
                        {levelInfo.nextCoins
                          ? `Yana ${formatUzNumber(remainingToNext)} TapCoin ishlang`
                          : 'Maksimal darajaga yetdingiz!'}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col items-end shrink-0 w-[132px]">
                    <div className="w-full h-[7px] rounded-full bg-stone-800/95 overflow-hidden">
                      <div
                        className="h-full gold-progress-fill rounded-full transition-all duration-300"
                        style={{ width: `${levelProgressPct}%` }}
                      />
                    </div>
                    <div className="text-[11.5px] font-semibold text-stone-100 tabular-nums mt-1.5 whitespace-nowrap">
                      {formatUzNumber(state.balance)} / {formatUzNumber(nextLevelTarget)}
                    </div>
                  </div>
                </button>
              </div>
            </div>
          )}

          {activeTab === 'tasks' && (
            <TasksTabView
              state={state}
              rewardRestriction={rewardRestriction}
              dynamicTasks={dynamicTasks}
              tasksLoading={tasksLoading}
              verifyingTaskId={verifyingTaskId}
              validReferralCount={effectiveValidReferralCount}
              sponsorChannels={sponsorChannels}
              sponsorsLoading={sponsorsLoading}
              verifyingSponsorId={verifyingSponsorId}
              onClaimDaily={handleClaimDaily}
              onVerifySponsor={handleVerifySponsor}
              onCompleteTask={handleCompleteTask}
              onNavigateTab={setActiveTab}
              onOpenSheet={setActiveSheet}
            />
          )}

          {activeTab === 'friends' && (
            <FriendsTabView
              userToken={userToken}
              referralData={referralData}
              referralLoading={referralLoading}
              referralRefreshSignal={referralStatsSignal}
              authError={authError}
              authMode={authMode}
              onApplyReferralCode={handleApplyReferralCode}
              onNotify={showToast}
            />
          )}

          {activeTab === 'profile' && (
            <ProfileTabView
              state={state}
              rewardRestriction={rewardRestriction}
              totalTasksCount={tasksLoadedOnce ? dynamicTasks.length : TASKS.length}
              validReferralCount={effectiveValidReferralCount}
              isTelegramAdmin={isTelegramAdmin}
              onOpenSheet={setActiveSheet}
              onUpdateName={handleUpdateName}
            />
          )}
        </main>

        {/* BOTTOM NAVIGATION DOCK */}
        <BottomNav
          activeTab={activeTab}
          onSelectTab={(tab) => setActiveTab(tab)}
          onCenterTap={() => {
            if (activeTab !== 'home') {
              setActiveTab('home');
            } else {
              handleCoinTap();
            }
          }}
          pendingTasksCount={pendingTasksCount}
        />

        {/* INTERACTIVE BOTTOM SHEETS */}
        <Sheets
          activeSheet={activeSheet}
          userToken={userToken}
          balanceRefreshSignal={balanceRefreshSignal}
          state={state}
          sponsorChannels={sponsorChannels}
          sponsorsLoading={sponsorsLoading}
          verifyingSponsorId={verifyingSponsorId}
          leaderboardData={leaderboardData}
          leaderboardLoading={leaderboardLoading}
          leaderboardError={leaderboardError}
          leaderboardMode={leaderboardMode}
          isTelegramAdmin={isTelegramAdmin}
          onClose={() => setActiveSheet(null)}
          onOpenAdmin={() => {
            if (isTelegramAdmin) setActiveSheet('admin');
          }}
          onChangeLeaderboardMode={(mode) => setLeaderboardMode(mode)}
          onRefreshLeaderboard={() => {
            void refreshLeaderboard(leaderboardMode);
          }}
          onClaimDaily={handleClaimDaily}
          onVerifySponsor={handleVerifySponsor}
          onUseFreeRefill={handleUseFreeRefill}
          onUpgradeTapPower={handleUpgradeTapPower}
          onUpgradeEnergyLimit={handleUpgradeEnergyLimit}
          onUpgradeRechargeSpeed={handleUpgradeRechargeSpeed}
          onToggleSetting={handleToggleSetting}
        />

        {/* ADMIN REVIEW, FAKE-USER AUDIT, SPONSOR CHANNELS & LOGS PANEL (Authorized Telegram ID 1011130669 ONLY) */}
        {isTelegramAdmin && activeSheet === 'admin' && (
          <React.Suspense
            fallback={
              <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 px-4 backdrop-blur-md">
                <div className="rounded-2xl border border-amber-500/20 bg-[#141110] px-5 py-4 text-center shadow-2xl">
                  <div className="mx-auto mb-2.5 h-6 w-6 animate-spin rounded-full border-2 border-amber-400 border-t-transparent" />
                  <p className="text-xs font-semibold text-amber-200">
                    Admin panel yuklanmoqda...
                  </p>
                </div>
              </div>
            }
          >
            <AdminPanelSheet
              open={true}
              userToken={userToken}
              isTelegramAdmin={isTelegramAdmin}
              adminToken={adminToken}
              onSetAdminToken={setAdminToken}
              onClose={() => setActiveSheet(null)}
              onRefreshUserData={() => {
                if (userToken) {
                  refreshServerGameState(userToken);
                  refreshServerReferrals(userToken);
                  refreshSponsorChannels(userToken);
                  refreshDynamicTasks(userToken);
                }
              }}
              onNotify={showToast}
            />
          </React.Suspense>
        )}
      </div>
    </div>
  );
}
