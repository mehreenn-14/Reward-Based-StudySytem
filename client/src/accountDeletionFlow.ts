export interface AccountDeletionState {
  confirming: boolean;
  inFlight: boolean;
  error: string | null;
}

export type DeleteAccountFn = () => Promise<{ deleted: boolean }>;

/**
 * Pure state machine for the Profile "Delete my account" confirmation step (AC-024).
 * Extracted so Cancel-sends-nothing and in-flight deduplication can be verified in Vitest
 * without adding any extra test library.
 */
export class AccountDeletionFlow {
  private state: AccountDeletionState = {
    confirming: false,
    inFlight: false,
    error: null,
  };

  getState(): AccountDeletionState {
    return { ...this.state };
  }

  openConfirmation(): AccountDeletionState {
    if (this.state.inFlight) {
      return this.getState();
    }
    this.state = {
      confirming: true,
      inFlight: false,
      error: null,
    };
    return this.getState();
  }

  /** Cancelling the confirmation sends no network request. */
  cancelConfirmation(): AccountDeletionState {
    if (this.state.inFlight) {
      return this.getState();
    }
    this.state = {
      confirming: false,
      inFlight: false,
      error: null,
    };
    return this.getState();
  }

  async confirmDelete(
    deleteFn: DeleteAccountFn,
    onDeleted: () => void,
    onStateChange?: (next: AccountDeletionState) => void,
  ): Promise<boolean> {
    if (!this.state.confirming || this.state.inFlight) {
      return false;
    }

    this.state = {
      confirming: true,
      inFlight: true,
      error: null,
    };
    onStateChange?.(this.getState());

    try {
      await deleteFn();
      this.state = {
        confirming: false,
        inFlight: false,
        error: null,
      };
      onStateChange?.(this.getState());
      onDeleted();
      return true;
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'Failed to delete account';
      this.state = {
        confirming: true,
        inFlight: false,
        error: message,
      };
      onStateChange?.(this.getState());
      return false;
    }
  }
}
