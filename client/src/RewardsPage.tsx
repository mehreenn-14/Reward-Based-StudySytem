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

const fieldStyle = {
  display: 'block',
  marginBottom: '0.75rem',
} as const;

const inputStyle = {
  display: 'block',
  width: '100%',
  padding: '0.4rem',
  marginTop: '0.25rem',
  boxSizing: 'border-box',
} as const;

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
    <li
      style={{
        border: '1px solid #d1d5db',
        padding: '0.75rem',
        marginBottom: '0.75rem',
        listStyle: 'none',
      }}
    >
      {editing ? (
        <form onSubmit={(e) => void handleSave(e)}>
          <label style={fieldStyle}>
            Title (1–100 characters)
            <input
              type="text"
              required
              maxLength={100}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={busy}
              style={inputStyle}
            />
          </label>
          <label style={fieldStyle}>
            Cost (Coins, min {REWARD_MIN_COST_COINS})
            <input
              type="number"
              required
              min={REWARD_MIN_COST_COINS}
              step={1}
              value={costText}
              onChange={(e) => setCostText(e.target.value)}
              disabled={busy}
              style={inputStyle}
            />
          </label>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button type="submit" disabled={busy}>
              {busy ? 'Saving...' : 'Save'}
            </button>
            <button type="button" disabled={busy} onClick={handleCancelEdit}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
            <strong>{reward.title}</strong>
            <span>
              <strong>{reward.cost}</strong> Coins
            </span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.5rem', alignItems: 'center' }}>
            {confirmingDelete ? (
              <>
                <span>Delete this reward?</span>
                <button type="button" disabled={actionsDisabled} onClick={() => void handleConfirmDelete()}>
                  {busy ? 'Deleting...' : 'Confirm delete'}
                </button>
                <button type="button" disabled={actionsDisabled} onClick={() => setConfirmingDelete(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={actionsDisabled}
                  onClick={() => onStartBuy(reward)}
                >
                  Buy
                </button>
                <button
                  type="button"
                  disabled={actionsDisabled}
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
    <section>
      <h2>Reward Store</h2>
      {error && <p style={{ color: '#b91c1c' }}>{error}</p>}
      {notice && <p style={{ color: '#15803d' }}>{notice}</p>}

      {confirmState && (
        <div
          role="dialog"
          aria-label="Confirm reward purchase"
          style={{
            border: '2px solid #1d4ed8',
            background: '#eff6ff',
            padding: '0.85rem',
            marginBottom: '1rem',
            borderRadius: '4px',
          }}
        >
          <p style={{ margin: '0 0 0.5rem 0', fontWeight: 600 }}>Confirm Purchase</p>
          <p style={{ margin: '0 0 0.5rem 0' }}>
            Buy <strong>{confirmState.reward.title}</strong> for{' '}
            <strong>{confirmState.reward.cost}</strong> Coins?
          </p>
          {confirmState.error && (
            <p role="alert" style={{ color: '#b91c1c', margin: '0 0 0.5rem 0' }}>
              {confirmState.error}
            </p>
          )}
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button
              type="button"
              disabled={confirmState.inFlight}
              onClick={() => void handleConfirmBuy()}
            >
              {confirmState.inFlight ? 'Buying...' : 'Confirm'}
            </button>
            <button
              type="button"
              disabled={confirmState.inFlight}
              onClick={handleCancelBuy}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <form onSubmit={(e) => void handleCreate(e)} style={{ marginBottom: '1.5rem' }}>
        <label style={fieldStyle}>
          Title (1–100 characters)
          <input
            type="text"
            required
            maxLength={100}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            style={inputStyle}
          />
        </label>
        <label style={fieldStyle}>
          Cost (Coins, min {REWARD_MIN_COST_COINS})
          <input
            type="number"
            required
            min={REWARD_MIN_COST_COINS}
            step={1}
            value={costText}
            onChange={(e) => setCostText(e.target.value)}
            style={inputStyle}
          />
        </label>
        <button type="submit" disabled={submitting}>
          {submitting ? 'Adding...' : 'Add Reward'}
        </button>
      </form>

      {loading ? (
        <p>Loading rewards...</p>
      ) : rewards.length === 0 ? (
        <p>No rewards in your store yet.</p>
      ) : (
        <ul style={{ padding: 0 }}>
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
