import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ApiError,
  buyReward,
  createReward,
  deleteReward,
  fetchRewards,
  updateReward,
  type RewardData,
} from './api';
import {
  RewardPurchaseFlow,
  type PurchaseConfirmationState,
} from './rewardPurchaseFlow';

const REWARD_MIN_COST_COINS = 10;

function errorMessageOf(err: unknown): string {
  if (err instanceof ApiError) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'Something went wrong';
}

function parseCostInput(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return Number.NaN;
  }
  return Number(trimmed);
}

function RewardBoxIcon() {
  return (
    <svg className="shop-item__icon" viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <rect x="10" y="24" width="44" height="30" rx="5" fill="#e8c38e" stroke="#5a3624" strokeWidth="2.4" />
      <rect x="7" y="18" width="50" height="10" rx="4" fill="#9a3a47" stroke="#5a3624" strokeWidth="2.4" />
      <rect x="28" y="18" width="8" height="36" fill="#e1a948" stroke="#5a3624" strokeWidth="2" />
      <path d="M32 18 C24 8, 14 11, 20 18 M32 18 C40 8, 50 11, 44 18" stroke="#9a3a47" strokeWidth="3" strokeLinecap="round" fill="#ecc06b" />
    </svg>
  );
}

function RewardShelfItem({
  reward,
  onSelect,
}: {
  reward: RewardData;
  onSelect: (reward: RewardData, trigger: HTMLButtonElement) => void;
}) {
  return (
    <li>
      <button
        type="button"
        className="shop-item"
        onClick={(e) => onSelect(reward, e.currentTarget)}
        aria-label={`${reward.title}, ${reward.cost} Coins`}
      >
        <RewardBoxIcon />
        <span className="shop-item__title">{reward.title}</span>
        <span className="cost-pill" aria-hidden="true">
          -{reward.cost}
        </span>
      </button>
    </li>
  );
}

function RewardActionDialog({
  reward,
  purchaseInFlight,
  onBuy,
  onSave,
  onDelete,
  onClose,
}: {
  reward: RewardData;
  purchaseInFlight: boolean;
  onBuy: (reward: RewardData) => void;
  onSave: (rewardId: string, input: { title: string; cost: number }) => Promise<void>;
  onDelete: (rewardId: string) => Promise<void>;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<'actions' | 'edit' | 'delete'>('actions');
  const [title, setTitle] = useState(reward.title);
  const [costText, setCostText] = useState(String(reward.cost));
  const [busy, setBusy] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setTitle(reward.title);
    setCostText(String(reward.cost));
    setMode('actions');
  }, [reward]);

  // Focus first control inside the dialog and handle Escape + Tab focus trapping
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const focusables = () =>
      Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      );
    focusables()[0]?.focus();

    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy && !purchaseInFlight) {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const els = focusables();
      if (els.length === 0) return;
      const first = els[0];
      const last = els[els.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mode, busy, purchaseInFlight, onClose]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await onSave(reward.id, { title, cost: parseCostInput(costText) });
      onClose();
    } catch {
      // Page-level error banner displays validation or API errors
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDelete() {
    setBusy(true);
    try {
      await onDelete(reward.id);
      onClose();
    } finally {
      setBusy(false);
    }
  }

  const actionsDisabled = busy || purchaseInFlight;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shop-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !actionsDisabled) {
          onClose();
        }
      }}
    >
      <div className="modal-panel" ref={panelRef}>
        <div className="modal-panel__header">
          <h3 id="shop-dialog-title">{reward.title}</h3>
        </div>
        <div className="modal-panel__body">
          {mode === 'edit' ? (
            <form className="inline-edit-form" onSubmit={(e) => void handleSave(e)}>
              <label className="field">
                Title (1–100 characters)
                <input
                  type="text"
                  required
                  maxLength={100}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  disabled={busy}
                  className="input"
                />
              </label>
              <label className="field">
                Cost (Coins, min {REWARD_MIN_COST_COINS})
                <input
                  type="number"
                  required
                  min={REWARD_MIN_COST_COINS}
                  step={1}
                  value={costText}
                  onChange={(e) => setCostText(e.target.value)}
                  disabled={busy}
                  className="input"
                />
              </label>
              <div className="shop-dialog__actions shop-dialog__actions--row">
                <button
                  type="submit"
                  disabled={busy}
                  className={`btn btn--primary btn--sm${busy ? ' btn--loading' : ''}`}
                >
                  {busy ? 'Saving...' : 'Save'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className="btn btn--soft btn--sm"
                  onClick={() => {
                    setTitle(reward.title);
                    setCostText(String(reward.cost));
                    setMode('actions');
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : mode === 'delete' ? (
            <>
              <p className="shop-dialog__confirm">Delete this reward?</p>
              <div className="shop-dialog__actions shop-dialog__actions--row">
                <button
                  type="button"
                  disabled={actionsDisabled}
                  className={`btn btn--danger btn--sm${busy ? ' btn--loading' : ''}`}
                  onClick={() => void handleConfirmDelete()}
                >
                  {busy ? 'Deleting...' : 'Confirm delete'}
                </button>
                <button
                  type="button"
                  disabled={actionsDisabled}
                  className="btn btn--soft btn--sm"
                  onClick={() => setMode('actions')}
                >
                  Cancel
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="shop-dialog__price">
                <span>Price:</span>
                <span className="cost-pill" aria-label={`${reward.cost} Coins`}>
                  -{reward.cost}
                </span>
              </p>
              <div className="shop-dialog__actions">
                <button
                  type="button"
                  disabled={actionsDisabled}
                  className="btn btn--primary"
                  onClick={() => {
                    onClose();
                    onBuy(reward);
                  }}
                >
                  Buy
                </button>
                <button
                  type="button"
                  disabled={actionsDisabled}
                  className="btn btn--secondary"
                  onClick={() => setMode('edit')}
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={actionsDisabled}
                  className="btn btn--danger"
                  onClick={() => setMode('delete')}
                >
                  Delete
                </button>
                <button
                  type="button"
                  disabled={actionsDisabled}
                  className="btn btn--soft btn--sm"
                  onClick={onClose}
                >
                  Close
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function RewardsPage({
  onRewardPurchased,
}: {
  onRewardPurchased?: () => Promise<void> | void;
}) {
  const [rewards, setRewards] = useState<RewardData[]>([]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [costText, setCostText] = useState(String(REWARD_MIN_COST_COINS));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const purchaseFlowRef = useRef<RewardPurchaseFlow | null>(null);
  if (purchaseFlowRef.current === null) {
    purchaseFlowRef.current = new RewardPurchaseFlow(buyReward);
  }
  const [confirmState, setConfirmState] = useState<PurchaseConfirmationState | null>(null);
  const [selectedReward, setSelectedReward] = useState<RewardData | null>(null);
  const lastTriggerRef = useRef<HTMLButtonElement | null>(null);

  function openRewardDialog(reward: RewardData, trigger: HTMLButtonElement) {
    lastTriggerRef.current = trigger;
    setSelectedReward(reward);
  }

  function closeRewardDialog() {
    setSelectedReward(null);
    const trigger = lastTriggerRef.current;
    if (trigger && trigger.isConnected) {
      window.requestAnimationFrame(() => trigger.focus());
    }
  }

  const loadRewards = useCallback(async () => {
    setLoading(true);
    try {
      const list = await fetchRewards();
      setRewards(list);
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRewards();
  }, [loadRewards]);

  function handleStartBuy(reward: RewardData) {
    setError(null);
    setNotice(null);
    const next = purchaseFlowRef.current!.open(reward);
    setConfirmState(next);
  }

  function handleCancelBuy() {
    const next = purchaseFlowRef.current!.cancel();
    setConfirmState(next);
  }

  async function handleConfirmBuy() {
    setError(null);
    setNotice(null);
    const flow = purchaseFlowRef.current!;
    const pending = flow.confirm();
    setConfirmState(flow.getState());

    const result = await pending;
    setConfirmState(flow.getState());

    if (result.outcome === 'PURCHASED') {
      setNotice(`Purchased "${result.reward.title}" for ${result.reward.cost} Coins.`);
      await Promise.resolve(onRewardPurchased?.());
    }
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const cost = parseCostInput(costText);
    if (!Number.isInteger(cost) || cost < REWARD_MIN_COST_COINS) {
      setError(`Reward cost must be a whole number of at least ${REWARD_MIN_COST_COINS} Coins`);
      return;
    }

    setSubmitting(true);
    try {
      await createReward({ title, cost });
      setTitle('');
      setCostText(String(REWARD_MIN_COST_COINS));
      await loadRewards();
    } catch (err) {
      setError(errorMessageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSave(rewardId: string, input: { title: string; cost: number }) {
    setError(null);
    setNotice(null);
    if (!Number.isInteger(input.cost) || input.cost < REWARD_MIN_COST_COINS) {
      const msg = `Reward cost must be a whole number of at least ${REWARD_MIN_COST_COINS} Coins`;
      setError(msg);
      throw new Error(msg);
    }
    try {
      await updateReward(rewardId, input);
      setConfirmState(purchaseFlowRef.current!.cancel());
      await loadRewards();
    } catch (err) {
      setError(errorMessageOf(err));
      throw err;
    }
  }

  async function handleDelete(rewardId: string) {
    setError(null);
    setNotice(null);
    try {
      await deleteReward(rewardId);
      setConfirmState(purchaseFlowRef.current!.cancel());
      await loadRewards();
    } catch (err) {
      setError(errorMessageOf(err));
    }
  }

  return (
    <section className="shop" aria-labelledby="shop-heading">
      <div className="shop-awning" aria-hidden="true" />

      <div className="shop-front">
        <div className="shop-sign">
          <h2 id="shop-heading" className="shop-sign__title">
            Reward Store
          </h2>
        </div>

        {error && (
          <p role="alert" className="feedback feedback--error">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="feedback feedback--success">
            {notice}
          </p>
        )}

        {selectedReward && (
          <RewardActionDialog
            reward={selectedReward}
            purchaseInFlight={confirmState?.inFlight ?? false}
            onBuy={handleStartBuy}
            onSave={handleSave}
            onDelete={handleDelete}
            onClose={closeRewardDialog}
          />
        )}

        {confirmState && (
          <div
            className="modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Confirm reward purchase"
          >
            <div className="modal-panel">
              <div className="modal-panel__header">
                <h3>Confirm Purchase</h3>
              </div>
              <div className="modal-panel__body">
                <p>
                  Buy <strong>{confirmState.reward.title}</strong> for{' '}
                  <strong>{confirmState.reward.cost}</strong> Coins?
                </p>
                {confirmState.error && (
                  <p role="alert" className="feedback feedback--error">
                    {confirmState.error}
                  </p>
                )}
                <div className="modal-panel__actions">
                  <button
                    type="button"
                    disabled={confirmState.inFlight}
                    className={`btn btn--primary${confirmState.inFlight ? ' btn--loading' : ''}`}
                    onClick={() => void handleConfirmBuy()}
                  >
                    {confirmState.inFlight ? 'Buying...' : 'Confirm'}
                  </button>
                  <button
                    type="button"
                    disabled={confirmState.inFlight}
                    className="btn btn--soft"
                    onClick={handleCancelBuy}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="shop-stock">
          <h3 className="shop-stock__label">Stock a new item</h3>
          <form className="create-form" onSubmit={(e) => void handleCreate(e)}>
            <div className="create-form__grid">
              <label className="field">
                Title (1–100 characters)
                <input
                  type="text"
                  required
                  maxLength={100}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="input"
                />
              </label>
              <label className="field">
                Cost (Coins, min {REWARD_MIN_COST_COINS})
                <input
                  type="number"
                  required
                  min={REWARD_MIN_COST_COINS}
                  step={1}
                  value={costText}
                  onChange={(e) => setCostText(e.target.value)}
                  className="input"
                />
              </label>
            </div>
            <button
              type="submit"
              disabled={submitting}
              className={`btn btn--primary${submitting ? ' btn--loading' : ''}`}
            >
              {submitting ? 'Adding...' : 'Add Reward'}
            </button>
          </form>
        </div>

        {loading ? (
          <p className="state-box shop-empty">Loading rewards...</p>
        ) : rewards.length === 0 ? (
          <p className="state-box shop-empty">No rewards in your store yet.</p>
        ) : (
          <div className="shop-cabinet">
            <ul className="shop-shelves">
              {rewards.map((reward) => (
                <RewardShelfItem
                  key={reward.id}
                  reward={reward}
                  onSelect={openRewardDialog}
                />
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
