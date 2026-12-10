export interface PerSessionUiState {
  readonly draft: string;
  readonly scrollTop: number;
  readonly stuck: boolean;
  readonly expanded: readonly string[];
}

export const EMPTY_SESSION_UI_STATE: PerSessionUiState = {
  draft: "",
  scrollTop: 0,
  stuck: true,
  expanded: [],
};

export class SessionUiStateStore {
  private readonly entries = new Map<string, PerSessionUiState>();

  save(sessionId: string | null | undefined, state: PerSessionUiState): void {
    if (!sessionId) return;
    this.entries.set(sessionId, {
      draft: state.draft,
      scrollTop: Math.max(0, state.scrollTop),
      stuck: state.stuck,
      expanded: [...state.expanded],
    });
  }

  read(sessionId: string | null | undefined): PerSessionUiState {
    if (!sessionId) return EMPTY_SESSION_UI_STATE;
    const stored = this.entries.get(sessionId);
    if (stored === undefined) return EMPTY_SESSION_UI_STATE;
    return {
      draft: stored.draft,
      scrollTop: stored.scrollTop,
      stuck: stored.stuck,
      expanded: [...stored.expanded],
    };
  }

  clearDraft(sessionId: string | null | undefined): void {
    if (!sessionId) return;
    const stored = this.entries.get(sessionId);
    if (stored === undefined) return;
    this.entries.set(sessionId, { ...stored, draft: "" });
  }
}
