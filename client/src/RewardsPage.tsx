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

function RewardRow({
  reward,
  purchaseInFlight,
  onStartBuy,
  onSave,
  onDelete,
}: {
  reward: RewardData;
  purchaseInFlight: boolean;
  onStartBuy: (reward: RewardData) => void;
  onSave: (rewardId: string, input: { title: string; cost: number }) => Promise<void>;
  onDelete: (rewardId: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [title, setTitle] = useState(reward.title);
  const [costText, setCostText] = useState(String(reward.cost));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTitle(reward.title);
    setCostText(String(reward.cost));
  }, [reward.title, reward.cost]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await onSave(reward.id, { title, cost: parseCostInput(costText) });
      setEditing(false);
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDelete() {
    setBusy(true);
    try {
      await onDelete(reward.id);
    } finally {
      setBusy(false);
      setConfirmingDelete(false);
    }
  }

  function handleCancelEdit() {
    setTitle(reward.title);
    setCostText(String(reward.cost));
    setEditing(false);
  }

  const actionsDisabled = busy || purchaseInFlight;

  return (
    <li className="item-row store-row">
      {editing ? (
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
          <div className="row-actions">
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
              onClick={handleCancelEdit}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="store-row__main">
            <strong className="store-row__title">{reward.title}</strong>
            <span className="cost-pill" aria-label={`${reward.cost} Coins`}>
              -{reward.cost}
            </span>
          </div>
          <div className="row-actions">
            {confirmingDelete ? (
              <>
                <span className="row-confirm-text">Delete this reward?</span>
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
                  onClick={() => setConfirmingDelete(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={actionsDisabled}
                  className="btn btn--primary btn--sm"
                  onClick={() => onStartBuy(reward)}
                >
                  Buy
                </button>
                <button
                  type="button"
                  disabled={actionsDisabled}
                  className="btn btn--secondary btn--sm"
                  onClick={() => {
                    setConfirmingDelete(false);
                    setEditing(true);
                  }}
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={actionsDisabled}
                  className="btn btn--danger btn--sm"
                  onClick={() => setConfirmingDelete(true)}
                >
                  Delete
                </button>
              </>
            )}
          </div>
        </>
      )}
    </li>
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
    <section className="glass-panel page-panel store-panel">
      <div className="page-panel__header">
        <h2>Reward Store</h2>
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

      {loading ? (
        <p className="state-box">Loading rewards...</p>
      ) : rewards.length === 0 ? (
        <p className="state-box">No rewards in your store yet.</p>
      ) : (
        <ul className="item-list store-list">
          {rewards.map((reward) => (
            <RewardRow
              key={reward.id}
              reward={reward}
              purchaseInFlight={confirmState?.inFlight ?? false}
              onStartBuy={handleStartBuy}
              onSave={handleSave}
              onDelete={handleDelete}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
