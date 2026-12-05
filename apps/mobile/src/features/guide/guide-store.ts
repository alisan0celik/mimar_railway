import type { UserDTO } from "@mimar/shared";
import { create } from "zustand";

import { useAuthStore } from "../../store/authStore";
import {
  emptyOnboardingState,
  fetchRemoteState,
  loadLocalState,
  pickNewerState,
  pushRemoteState,
  saveLocalState,
} from "./guide-storage";
import { resolveTourSteps } from "./tour-filter";
import { GUIDE_RELEASED_AT, TOURS, TOURS_AT_RELEASE } from "./tours";
import type { ChecklistItemId, GuideScreenId, OnboardingState, ResolvedStep, TourId } from "./types";

export type GuideQueueItem =
  | {
      kind: "tour";
      id: TourId;
      /** Öğenin ait olduğu ekran; ekran odaktan çıkınca öğe düşürülür. */
      screen: GuideScreenId;
      steps: ResolvedStep[];
      persistSeen: boolean;
    }
  | { kind: "welcome"; id: "welcome"; screen: GuideScreenId };

type GuideState = {
  userId: string | null;
  hydrated: boolean;
  data: OnboardingState;
  active: GuideQueueItem | null;
  activeIndex: number;
  /** Etkin turda en az bir adım gerçekten gösterildi mi. */
  activeDisplayed: boolean;
  queue: GuideQueueItem[];
  focusedScreens: GuideScreenId[];
  armedTourId: TourId | null;
};

const PUSH_DEBOUNCE_MS = 1500;

const initialState: GuideState = {
  userId: null,
  hydrated: false,
  data: emptyOnboardingState(),
  active: null,
  activeIndex: 0,
  activeDisplayed: false,
  queue: [],
  focusedScreens: [],
  armedTourId: null,
};

export const useGuideStore = create<GuideState>(() => ({ ...initialState }));

function eligibleUser(): UserDTO | null {
  const user = useAuthStore.getState().user;
  if (!user?.companyId || user.approvalStatus !== "approved") return null;
  return user;
}

function guideUser(user: UserDTO) {
  return { permissions: user.permissions ?? [], roles: user.roles ?? [] };
}

/** Hesap öğreticiden önce açılmış mı (bkz. `GUIDE_RELEASED_AT`). */
function predatesGuide(user: UserDTO | null): boolean {
  const createdAt = Date.parse(user?.createdAt ?? "");
  return Number.isFinite(createdAt) && createdAt < GUIDE_RELEASED_AT;
}

/** Eski hesaplar için: o günkü turlar görülmüş, karşılama ve kurulum listesi kapalı. */
function skippedGuideState(updatedAt: string | null): OnboardingState {
  const seenTours: Record<string, number> = {};
  for (const tourId of TOURS_AT_RELEASE) {
    const { version, steps } = TOURS[tourId];
    for (const step of steps) seenTours[stepSeenKey(tourId, step.id)] = version;
  }
  return {
    ...emptyOnboardingState(),
    seenTours,
    welcomeSeen: true,
    checklistDismissed: true,
    updatedAt,
  };
}

let pushTimer: ReturnType<typeof setTimeout> | null = null;

function cancelPendingPush() {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = null;
}

function schedulePush() {
  cancelPendingPush();
  pushTimer = setTimeout(() => {
    pushTimer = null;
    const { userId, data } = useGuideStore.getState();
    if (!userId) return;
    void pushRemoteState(data).then((ok) => {
      const current = useGuideStore.getState();
      // Bu arada yeni bir değişiklik yapıldıysa onun push'u ayrıca gelecek.
      if (!ok || current.userId !== userId || current.data !== data) return;
      void saveLocalState(userId, { state: data, dirty: false });
    });
  }, PUSH_DEBOUNCE_MS);
}

function updateData(mutate: (data: OnboardingState) => OnboardingState) {
  const { userId, data } = useGuideStore.getState();
  if (!userId) return;
  const next = { ...mutate(data), updatedAt: new Date().toISOString() };
  useGuideStore.setState({ data: next });
  void saveLocalState(userId, { state: next, dirty: true });
  schedulePush();
}

export async function startGuideSession(userId: string): Promise<void> {
  const current = useGuideStore.getState();
  if (current.userId === userId) return;

  cancelPendingPush();
  useGuideStore.setState({ ...initialState, focusedScreens: current.focusedScreens, userId });

  const legacy = predatesGuide(useAuthStore.getState().user);
  const local = await loadLocalState(userId);
  if (useGuideStore.getState().userId !== userId) return;
  const stored = local?.state ?? emptyOnboardingState();
  // Eski hesapta durum hiç yazılmamışsa sunucu yanıtı beklenirken de bir şey açılmasın.
  const initial = legacy && stored.updatedAt === null ? skippedGuideState(null) : stored;
  useGuideStore.setState({ data: initial, hydrated: true });

  const remote = await fetchRemoteState();
  if (useGuideStore.getState().userId !== userId) return;
  const latest = useGuideStore.getState().data;
  const hasLocal = Boolean(local) || latest.updatedAt !== null;
  let { state, needsPush } = pickNewerState(
    hasLocal ? { state: latest, dirty: local?.dirty ?? false } : null,
    remote,
  );
  if (legacy && state.updatedAt === null) {
    if (remote) {
      // Ne bu cihazda ne sunucuda yazılmış bir durum var: öğretici bu hesapta
      // kapalı olarak kaydedilir, diğer cihazlar da sunucudan bunu alır.
      state = skippedGuideState(new Date().toISOString());
      needsPush = true;
    } else {
      // Sunucuya ulaşılamadı: bu oturumda kapalı kalır ama kaydedilmez; sunucuda
      // bir durum varsa (ör. başka cihazda turlar yeniden açıldı) o ezilmesin.
      state = latest;
    }
  }
  if (state !== useGuideStore.getState().data) {
    useGuideStore.setState({ data: state });
    void saveLocalState(userId, { state, dirty: needsPush });
  }
  if (needsPush) schedulePush();
}

export function endGuideSession(): void {
  cancelPendingPush();
  useGuideStore.setState((s) => ({ ...initialState, focusedScreens: s.focusedScreens }));
}

function isPending(id: GuideQueueItem["id"]): boolean {
  const { active, queue } = useGuideStore.getState();
  return active?.id === id || queue.some((item) => item.id === id);
}

function activateNext(queue: GuideQueueItem[]) {
  const { focusedScreens } = useGuideStore.getState();
  const remaining = queue.filter((item) => focusedScreens.includes(item.screen));
  const [next, ...rest] = remaining;
  useGuideStore.setState({
    active: next ?? null,
    activeIndex: 0,
    activeDisplayed: false,
    queue: rest,
  });
}

function enqueue(item: GuideQueueItem) {
  const { active, queue, focusedScreens } = useGuideStore.getState();
  if (!focusedScreens.includes(item.screen)) return;
  if (active) {
    useGuideStore.setState({ queue: [...queue, item] });
    return;
  }
  useGuideStore.setState({ active: item, activeIndex: 0, activeDisplayed: false });
}

function stepSeenKey(tourId: TourId, stepId: string): string {
  return `${tourId}.${stepId}`;
}

export function setScreenFocused(screen: GuideScreenId, focused: boolean): void {
  const state = useGuideStore.getState();
  if (focused) {
    if (!state.focusedScreens.includes(screen)) {
      useGuideStore.setState({ focusedScreens: [...state.focusedScreens, screen] });
    }
    return;
  }

  const focusedScreens = state.focusedScreens.filter((s) => s !== screen);
  const queue = state.queue.filter((item) => item.screen !== screen);
  useGuideStore.setState({ focusedScreens, queue });
  // Ekrandan çıkıldıysa (ör. bildirime dokunuldu) yarım tur görüldü sayılmaz.
  if (state.active?.screen === screen) activateNext(queue);
}

type RequestOptions = { force?: boolean };

export function requestTour(tourId: TourId, options: RequestOptions = {}): void {
  const state = useGuideStore.getState();
  if (!state.hydrated) return;
  const user = eligibleUser();
  if (!user) return;

  const armed = state.armedTourId === tourId;
  if (armed) useGuideStore.setState({ armedTourId: null });
  const force = options.force || armed;
  if (isPending(tourId)) return;

  const version = TOURS[tourId].version;
  const resolved = resolveTourSteps(tourId, guideUser(user));
  const steps = force
    ? resolved
    : resolved.filter((step) => (state.data.seenTours[stepSeenKey(tourId, step.id)] ?? 0) < version);
  if (steps.length === 0) return;

  enqueue({ kind: "tour", id: tourId, screen: tourId, steps, persistSeen: true });
}

/** Ana sayfa ilk kez açıldığında yalnızca karşılama. Ekran turu başlatmaz. */
export function requestWelcome(): void {
  const state = useGuideStore.getState();
  if (!state.hydrated || state.data.welcomeSeen) return;
  if (!eligibleUser() || isPending("welcome")) return;
  enqueue({ kind: "welcome", id: "welcome", screen: "dashboard" });
}

/** Kurulum listesinden açılan ekranda tur, daha önce görülmüş olsa da başlar. */
export function armTour(tourId: TourId): void {
  useGuideStore.setState({ armedTourId: tourId });
}

export function markStepDisplayed(): void {
  if (!useGuideStore.getState().activeDisplayed) {
    useGuideStore.setState({ activeDisplayed: true });
  }
}

export function goToStep(index: number): void {
  const { active } = useGuideStore.getState();
  if (!active || active.kind !== "tour") return;
  if (index < 0) return;
  if (index >= active.steps.length) {
    finishActiveTour();
    return;
  }
  useGuideStore.setState({ activeIndex: index });
}

/** "Atla" ve son adımdaki "Bitir" aynı yoldan geçer; tur görüldü sayılır. */
export function finishActiveTour(): void {
  const { active, activeDisplayed, queue } = useGuideStore.getState();
  if (!active) return;
  if (active.kind === "tour" && active.persistSeen && activeDisplayed) {
    const tourId = active.id;
    const version = TOURS[tourId].version;
    const seenSteps = Object.fromEntries(
      active.steps.map((step) => [stepSeenKey(tourId, step.id), version]),
    );
    updateData((d) => ({
      ...d,
      seenTours: { ...d.seenTours, ...seenSteps },
    }));
  }
  activateNext(queue);
}

export function acceptWelcome(): void {
  updateData((d) => ({ ...d, welcomeSeen: true }));
  activateNext(useGuideStore.getState().queue);
}

export function postponeWelcome(): void {
  updateData((d) => ({ ...d, welcomeSeen: true }));
  activateNext(useGuideStore.getState().queue);
}

export function resetTours(): void {
  updateData((d) => ({
    ...d,
    seenTours: {},
    welcomeSeen: false,
    checklistDismissed: false,
  }));
  useGuideStore.setState({ active: null, queue: [], activeIndex: 0, activeDisplayed: false });
}

export function dismissChecklist(): void {
  updateData((d) => ({ ...d, checklistDismissed: true }));
}

export function markChecklistDone(id: ChecklistItemId): void {
  const { userId, data } = useGuideStore.getState();
  if (!userId || data.checklistDone[id]) return;
  updateData((d) => ({ ...d, checklistDone: { ...d.checklistDone, [id]: true } }));
}
