import React, { useCallback, useEffect, useState } from 'react';
import { formatCents, ordersApi } from '../api/client';
import ErrorBanner from './ErrorBanner';

const ORDER_STATUS_BADGE = {
  PENDING_DEPOSIT: 'chip-gold',
  SKETCH_REVIEW: 'chip-peach',
  IN_PROGRESS: 'chip-violet',
  AWAITING_FINAL_PAYMENT: 'chip-primary',
  COMPLETED: 'chip-success',
  DISPUTED: 'chip-error',
  CANCELLED: 'chip-error',
};

const DISPUTE_REASONS = [
  'MISSED_UPDATE_DEADLINE',
  'MISSED_COMPLETION_DEADLINE',
  'QUALITY_MISMATCH',
  'UNRESPONSIVE_PARTY',
  'SCOPE_CREEP',
  'UNAUTHORIZED_USE',
  'PAYMENT_ISSUE',
  'OTHER',
];

function formatDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString();
}

export default function OrdersView({ currentUser, initialOrderId }) {
  const [orders, setOrders] = useState([]);
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  // Selected order workspace
  const [selectedOrderId, setSelectedOrderId] = useState(initialOrderId || null);
  const [orderDetail, setOrderDetail] = useState(null);
  const [updates, setUpdates] = useState([]);
  const [deliverable, setDeliverable] = useState(null);
  const [disputes, setDisputes] = useState([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);

  // Forms
  const [depositRef, setDepositRef] = useState('pay_dep_web_001');
  const [finalRef, setFinalRef] = useState('pay_fin_web_001');
  const [updateType, setUpdateType] = useState('SKETCH');
  const [updateNotes, setUpdateNotes] = useState('');
  const [updatePreviewUrl, setUpdatePreviewUrl] = useState('');
  const [watermarkPreviewUrl, setWatermarkPreviewUrl] = useState('');
  const [finalAssetKey, setFinalAssetKey] = useState('');
  const [finalFileSha256, setFinalFileSha256] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [disputeReason, setDisputeReason] = useState('QUALITY_MISMATCH');
  const [disputeDetails, setDisputeDetails] = useState('');

  useEffect(() => {
    if (initialOrderId) {
      setSelectedOrderId(initialOrderId);
    }
  }, [initialOrderId]);

  const loadOrders = useCallback(async () => {
    if (!currentUser) return;
    setLoading(true);
    setError(null);
    try {
      const res = await ordersApi.list({
        role: roleFilter,
        status: statusFilter || undefined,
        limit: 30,
      });
      setOrders(res.items || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [currentUser, roleFilter, statusFilter]);

  useEffect(() => {
    loadOrders();
  }, [loadOrders]);

  const loadOrderDetail = useCallback(async (orderId) => {
    if (!orderId) return;
    setDetailLoading(true);
    setError(null);
    try {
      const [detail, updatesRes, disputesRes] = await Promise.all([
        ordersApi.getById(orderId),
        ordersApi.listUpdates(orderId, { limit: 50 }),
        ordersApi.getDisputes(orderId),
      ]);
      setOrderDetail(detail);
      setUpdates(updatesRes.items || []);
      setDisputes(disputesRes.items || []);

      if (detail.deliverable) {
        try {
          const deliv = await ordersApi.getDeliverable(orderId);
          setDeliverable(deliv);
        } catch {
          setDeliverable(detail.deliverable);
        }
      } else {
        setDeliverable(null);
      }

      if (detail.clientId === currentUser?.id && detail.artistId !== currentUser?.id) {
        setUpdateType('REVISION_NOTE');
      } else {
        setUpdateType('SKETCH');
      }
    } catch (err) {
      setError(err);
    } finally {
      setDetailLoading(false);
    }
  }, [currentUser]);

  useEffect(() => {
    if (selectedOrderId) {
      loadOrderDetail(selectedOrderId);
    }
  }, [selectedOrderId, loadOrderDetail]);

  async function runAction(fn, successMsg) {
    setError(null);
    setNotice(null);
    setActionBusy(true);
    try {
      await fn();
      setNotice(successMsg);
      await Promise.all([loadOrders(), loadOrderDetail(selectedOrderId)]);
    } catch (err) {
      setError(err);
    } finally {
      setActionBusy(false);
    }
  }

  const isClient = orderDetail && currentUser && orderDetail.clientId === currentUser.id;
  const isArtist = orderDetail && currentUser && orderDetail.artistId === currentUser.id;

  return (
    <div className="stack" style={{ gap: 20 }}>
      <div className="row-between">
        <div>
          <h1 className="h1-display">Orders &amp; Commissions</h1>
          <p className="caption">
            Manage deposits, sketches, approvals, locked/unlocked deliverables, and disputes.
          </p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={loadOrders} disabled={loading}>
          {loading ? 'Refreshing...' : 'Refresh List'}
        </button>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      {notice && (
        <div className="alert alert-success" role="status">
          <div className="row-between">
            <span>{notice}</span>
            <button
              type="button"
              className="btn btn-tertiary btn-sm"
              onClick={() => setNotice(null)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="surface-panel">
        <div className="grid-2">
          <div className="field">
            <label htmlFor="order-role-filter">Participation</label>
            <select
              id="order-role-filter"
              className="select"
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value)}
            >
              <option value="all">All (Client &amp; Artist)</option>
              <option value="client">As Client</option>
              <option value="artist">As Artist</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="order-status-filter">Status</label>
            <select
              id="order-status-filter"
              className="select"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="">All statuses</option>
              <option value="PENDING_DEPOSIT">PENDING_DEPOSIT</option>
              <option value="SKETCH_REVIEW">SKETCH_REVIEW</option>
              <option value="IN_PROGRESS">IN_PROGRESS</option>
              <option value="AWAITING_FINAL_PAYMENT">AWAITING_FINAL_PAYMENT</option>
              <option value="COMPLETED">COMPLETED</option>
              <option value="DISPUTED">DISPUTED</option>
              <option value="CANCELLED">CANCELLED</option>
            </select>
          </div>
        </div>
      </div>

      {/* Orders List */}
      {orders.length === 0 && !loading ? (
        <div className="alert alert-info">
          No orders found with these filters. Explore artists to commission a tier.
        </div>
      ) : (
        <div className="grid-3">
          {orders.map((ord) => (
            <div
              key={ord.id}
              className="surface-panel"
              style={{
                borderColor: selectedOrderId === ord.id ? 'var(--primary)' : 'var(--border)',
                gap: 10,
              }}
            >
              <div className="row-between">
                <span className={`chip ${ORDER_STATUS_BADGE[ord.status] || 'chip-violet'}`}>
                  {ord.status}
                </span>
                <strong>{formatCents(ord.agreedPriceCents)}</strong>
              </div>
              <p style={{ fontSize: 13 }}>{ord.briefSummary}</p>
              <div className="caption mono">ID: {ord.id}</div>
              <div className="caption">
                Deposit: {ord.depositPaid ? 'Paid' : 'Pending'} ({formatCents(ord.depositAmountCents)}) ·
                Final: {ord.finalPaid ? 'Paid' : 'Pending'} ({formatCents(ord.finalAmountCents)})
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setSelectedOrderId(ord.id)}
              >
                {selectedOrderId === ord.id ? 'Viewing Details' : 'Open Order'}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Selected Order Workspace */}
      {selectedOrderId && (
        <div className="card">
          <div className="card-banner" />
          <div className="card-body">
            {detailLoading && !orderDetail ? (
              <p className="caption">Loading order details...</p>
            ) : orderDetail ? (
              <>
                <div className="row-between">
                  <div>
                    <div className="row">
                      <h2 className="h2-heading">Order Details</h2>
                      <span
                        className={`chip ${ORDER_STATUS_BADGE[orderDetail.status] || 'chip-violet'}`}
                      >
                        {orderDetail.status}
                      </span>
                    </div>
                    <span className="caption mono">{orderDetail.id}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-tertiary btn-sm"
                    onClick={() => {
                      setSelectedOrderId(null);
                      setOrderDetail(null);
                    }}
                  >
                    Close details
                  </button>
                </div>

                <div className="alert alert-info">
                  <strong>Brief:</strong> {orderDetail.briefSummary}
                </div>

                <div className="grid-3">
                  <div className="surface-panel" style={{ padding: 14, gap: 4 }}>
                    <span className="section-label">Amounts (50/50 Split)</span>
                    <div>Total: <strong>{formatCents(orderDetail.agreedPriceCents)}</strong></div>
                    <div className="caption">
                      Deposit: {formatCents(orderDetail.depositAmountCents)} (
                      {orderDetail.depositPaid ? 'Paid' : 'Pending'})
                    </div>
                    <div className="caption">
                      Final: {formatCents(orderDetail.finalAmountCents)} (
                      {orderDetail.finalPaid ? 'Paid' : 'Pending'})
                    </div>
                  </div>
                  <div className="surface-panel" style={{ padding: 14, gap: 4 }}>
                    <span className="section-label">Deadlines</span>
                    <div className="caption">
                      Next update due: <strong>{formatDate(orderDetail.nextUpdateDueAt)}</strong>
                    </div>
                    <div className="caption">
                      Target completion: <strong>{formatDate(orderDetail.targetCompletionAt)}</strong>
                    </div>
                    <div className="caption">
                      Sketch approved: <strong>{orderDetail.sketchApproved ? 'Yes' : 'No'}</strong>
                    </div>
                  </div>
                  <div className="surface-panel" style={{ padding: 14, gap: 4 }}>
                    <span className="section-label">Revisions</span>
                    <div>
                      Used:{' '}
                      <strong>
                        {orderDetail.revisionsUsed} / {orderDetail.maxRevisionsAllowed}
                      </strong>
                    </div>
                    <div className="caption">Total updates: {orderDetail.updatesCount}</div>
                    <div className="caption">
                      Active dispute: {orderDetail.hasActiveDispute ? 'Yes' : 'No'}
                    </div>
                  </div>
                </div>

                {/* Step 5: Pay Deposit (CLIENT, PENDING_DEPOSIT) */}
                {isClient && orderDetail.status === 'PENDING_DEPOSIT' && (
                  <form
                    className="surface-panel"
                    onSubmit={(e) => {
                      e.preventDefault();
                      runAction(
                        () =>
                          ordersApi.payDeposit(orderDetail.id, {
                            paymentReference: depositRef.trim(),
                            idempotencyKey: `dep_${orderDetail.id.slice(0, 8)}_${Date.now()}`,
                          }),
                        '50% deposit paid. Order transitioned to SKETCH_REVIEW.',
                      );
                    }}
                  >
                    <h3 className="h3-subheading">
                      Pay Initial Deposit ({formatCents(orderDetail.depositAmountCents)})
                    </h3>
                    <div className="row">
                      <input
                        className="input"
                        style={{ flex: 1, minWidth: 220 }}
                        type="text"
                        required
                        minLength={4}
                        value={depositRef}
                        onChange={(e) => setDepositRef(e.target.value)}
                        placeholder="Payment reference (min 4 chars)"
                      />
                      <button className="btn btn-primary" type="submit" disabled={actionBusy}>
                        {actionBusy ? 'Processing...' : 'Pay Deposit (50%)'}
                      </button>
                    </div>
                  </form>
                )}

                {/* Step 6: Approve Sketch (CLIENT, SKETCH_REVIEW) */}
                {isClient && orderDetail.status === 'SKETCH_REVIEW' && (
                  <div className="surface-panel">
                    <div className="row-between">
                      <div>
                        <h3 className="h3-subheading">Sketch Approval</h3>
                        <p className="caption">
                          Once satisfied with the sketch, approve it to transition to <code>IN_PROGRESS</code>.
                        </p>
                      </div>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={actionBusy}
                        onClick={() =>
                          runAction(
                            () => ordersApi.transition(orderDetail.id, { action: 'APPROVE_SKETCH' }),
                            'Sketch approved. Order transitioned to IN_PROGRESS.',
                          )
                        }
                      >
                        Approve Sketch (APPROVE_SKETCH)
                      </button>
                    </div>
                  </div>
                )}

                {/* Step 6: Updates Timeline & Form */}
                <div className="surface-panel">
                  <h3 className="h3-subheading">Updates &amp; Revision Notes</h3>
                  {updates.length === 0 ? (
                    <p className="caption">No updates posted for this order yet.</p>
                  ) : (
                    <div className="stack">
                      {updates.map((upd) => (
                        <div
                          key={upd.id}
                          style={{
                            padding: 12,
                            borderRadius: 10,
                            background: '#FFF6E9',
                            border: '1px solid var(--border)',
                          }}
                        >
                          <div className="row-between">
                            <span className="chip chip-violet">{upd.updateType}</span>
                            <span className="caption">{formatDate(upd.createdAt)}</span>
                          </div>
                          <p style={{ marginTop: 8, fontSize: 13 }}>{upd.notes}</p>
                          {upd.previewAssetUrl && (
                            <div style={{ marginTop: 6 }}>
                              <a
                                href={upd.previewAssetUrl}
                                target="_blank"
                                rel="noreferrer"
                                style={{ color: 'var(--primary)', fontSize: 12, fontWeight: 600 }}
                              >
                                View update preview
                              </a>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {['SKETCH_REVIEW', 'IN_PROGRESS'].includes(orderDetail.status) && (
                    <form
                      className="stack"
                      style={{ marginTop: 8 }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        const payload = {
                          updateType,
                          notes: updateNotes.trim(),
                        };
                        if (updatePreviewUrl.trim()) {
                          payload.previewAssetUrl = updatePreviewUrl.trim();
                        }
                        runAction(async () => {
                          await ordersApi.createUpdate(orderDetail.id, payload);
                          setUpdateNotes('');
                          setUpdatePreviewUrl('');
                        }, `Update (${updateType}) posted.`);
                      }}
                    >
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor="upd-type">Update Type</label>
                          <select
                            id="upd-type"
                            className="select"
                            value={updateType}
                            onChange={(e) => setUpdateType(e.target.value)}
                          >
                            {isArtist && <option value="SKETCH">SKETCH (Artist)</option>}
                            {isArtist && <option value="WIP_PROGRESS">WIP_PROGRESS (Artist)</option>}
                            {isArtist && <option value="BONUS_WIP">BONUS_WIP (Artist)</option>}
                            {isClient && <option value="REVISION_NOTE">REVISION_NOTE (Client)</option>}
                          </select>
                        </div>
                        <div className="field">
                          <label htmlFor="upd-url">Preview Asset URL (optional)</label>
                          <input
                            id="upd-url"
                            className="input"
                            type="url"
                            value={updatePreviewUrl}
                            onChange={(e) => setUpdatePreviewUrl(e.target.value)}
                            placeholder="https://cdn.example.com/sketch.png"
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor="upd-notes">Notes</label>
                        <textarea
                          id="upd-notes"
                          className="textarea"
                          required
                          value={updateNotes}
                          onChange={(e) => setUpdateNotes(e.target.value)}
                          placeholder="Describe the progress or requested adjustments..."
                        />
                      </div>
                      <button className="btn btn-secondary" type="submit" disabled={actionBusy}>
                        Post Update
                      </button>
                    </form>
                  )}
                </div>

                {/* Step 7 & 8: Deliverable (Submit, Locked Preview, Pay Final, Unlock) */}
                <div className="surface-panel">
                  <div className="row-between">
                    <h3 className="h3-subheading">Final Deliverable</h3>
                    {deliverable && (
                      <span
                        className={`chip ${deliverable.unlocked ? 'chip-success' : 'chip-gold'}`}
                      >
                        {deliverable.unlocked ? 'Unlocked (unlocked: true)' : 'Locked (unlocked: false)'}
                      </span>
                    )}
                  </div>

                  {!deliverable && isArtist && orderDetail.status === 'IN_PROGRESS' && (
                    <form
                      className="stack"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const payload = {
                          watermarkPreviewUrl: watermarkPreviewUrl.trim(),
                          finalAssetKey: finalAssetKey.trim(),
                        };
                        if (finalFileSha256.trim()) {
                          payload.finalFileSha256 = finalFileSha256.trim();
                        }
                        runAction(
                          () => ordersApi.submitDeliverable(orderDetail.id, payload),
                          'Deliverable submitted. Order transitioned to AWAITING_FINAL_PAYMENT.',
                        );
                      }}
                    >
                      <div className="field">
                        <label htmlFor="deliv-watermark">Watermarked Preview URL</label>
                        <input
                          id="deliv-watermark"
                          className="input"
                          type="url"
                          required
                          value={watermarkPreviewUrl}
                          onChange={(e) => setWatermarkPreviewUrl(e.target.value)}
                          placeholder="https://cdn.example.com/watermarked-preview.png"
                        />
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor="deliv-key">Final Asset Key (finalAssetKey)</label>
                          <input
                            id="deliv-key"
                            className="input"
                            type="text"
                            required
                            minLength={3}
                            value={finalAssetKey}
                            onChange={(e) => setFinalAssetKey(e.target.value)}
                            placeholder="deliverables/order-master-4k.png"
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="deliv-sha">SHA-256 (optional, 64 hex chars)</label>
                          <input
                            id="deliv-sha"
                            className="input"
                            type="text"
                            value={finalFileSha256}
                            onChange={(e) => setFinalFileSha256(e.target.value)}
                            placeholder="64 hexadecimal characters..."
                          />
                        </div>
                      </div>
                      <button className="btn btn-primary" type="submit" disabled={actionBusy}>
                        Submit Preliminary Deliverable
                      </button>
                    </form>
                  )}

                  {deliverable && (
                    <div className="stack">
                      <div className="caption">
                        Watermarked preview:{' '}
                        <a
                          href={deliverable.watermarkPreviewUrl}
                          target="_blank"
                          rel="noreferrer"
                          style={{ color: 'var(--primary)', fontWeight: 600 }}
                        >
                          {deliverable.watermarkPreviewUrl}
                        </a>
                      </div>

                      {deliverable.unlocked ? (
                        <div className="alert alert-success">
                          <div>
                            <strong>Final asset unlocked:</strong>{' '}
                            <code className="mono">{deliverable.finalAssetKey}</code>
                          </div>
                          {deliverable.finalFileSha256 && (
                            <div className="mono">SHA-256: {deliverable.finalFileSha256}</div>
                          )}
                        </div>
                      ) : (
                        <div className="alert alert-warning">
                          <strong>Deliverable locked:</strong>{' '}
                          <code>finalAssetKey</code> is <code>null</code> until final payment is completed.
                        </div>
                      )}

                      <div className="row">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={actionBusy}
                          onClick={() =>
                            runAction(async () => {
                              const res = await ordersApi.getDeliverable(orderDetail.id, {
                                requireUnlocked: true,
                              });
                              setDeliverable(res);
                            }, 'Unlocked deliverable verified (200 OK).')
                          }
                        >
                          Verify Unlock (?requireUnlocked=true)
                        </button>
                      </div>
                    </div>
                  )}

                  {isClient && orderDetail.status === 'AWAITING_FINAL_PAYMENT' && (
                    <form
                      className="stack"
                      style={{ marginTop: 8 }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        runAction(
                          () =>
                            ordersApi.payFinal(orderDetail.id, {
                              paymentReference: finalRef.trim(),
                              idempotencyKey: `fin_${orderDetail.id.slice(0, 8)}_${Date.now()}`,
                            }),
                          'Final payment completed. Order COMPLETED and deliverable unlocked.',
                        );
                      }}
                    >
                      <hr className="divider" />
                      <h4 className="h3-subheading">
                        Pay Final Balance ({formatCents(orderDetail.finalAmountCents)})
                      </h4>
                      <div className="row">
                        <input
                          className="input"
                          style={{ flex: 1, minWidth: 220 }}
                          type="text"
                          required
                          minLength={4}
                          value={finalRef}
                          onChange={(e) => setFinalRef(e.target.value)}
                          placeholder="Final payment reference"
                        />
                        <button className="btn btn-primary" type="submit" disabled={actionBusy}>
                          Pay Final Balance &amp; Unlock
                        </button>
                      </div>
                    </form>
                  )}
                </div>

                {/* Cancel & Disputes */}
                <div className="grid-2">
                  <div className="surface-panel">
                    <h3 className="h3-subheading">Disputes (/dispute)</h3>
                    {disputes.length === 0 ? (
                      <p className="caption">No disputes opened for this order.</p>
                    ) : (
                      <div className="stack">
                        {disputes.map((d) => (
                          <div
                            key={d.id}
                            className="alert alert-warning"
                            style={{ gap: 4 }}
                          >
                            <div className="row-between">
                              <strong>{d.reasonCode}</strong>
                              <span className="chip chip-gold">{d.resolutionStatus}</span>
                            </div>
                            <p style={{ fontSize: 13 }}>{d.details}</p>
                            {d.resolutionNotes && (
                              <span className="caption">Resolution: {d.resolutionNotes}</span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {!['COMPLETED', 'CANCELLED'].includes(orderDetail.status) && (
                      <form
                        className="stack"
                        onSubmit={(e) => {
                          e.preventDefault();
                          runAction(async () => {
                            await ordersApi.openDispute(orderDetail.id, {
                              reasonCode: disputeReason,
                              details: disputeDetails.trim(),
                            });
                            setDisputeDetails('');
                          }, 'Dispute opened successfully.');
                        }}
                      >
                        <div className="field">
                          <label htmlFor="disp-reason">Reason Code</label>
                          <select
                            id="disp-reason"
                            className="select"
                            value={disputeReason}
                            onChange={(e) => setDisputeReason(e.target.value)}
                          >
                            {DISPUTE_REASONS.map((code) => (
                              <option key={code} value={code}>
                                {code}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label htmlFor="disp-details">Details (min 10 characters)</label>
                          <textarea
                            id="disp-details"
                            className="textarea"
                            required
                            minLength={10}
                            value={disputeDetails}
                            onChange={(e) => setDisputeDetails(e.target.value)}
                            placeholder="Explain the reason for the dispute..."
                          />
                        </div>
                        <button className="btn btn-secondary" type="submit" disabled={actionBusy}>
                          Open Dispute
                        </button>
                      </form>
                    )}
                  </div>

                  {!['COMPLETED', 'CANCELLED', 'DISPUTED'].includes(orderDetail.status) && (
                    <div className="surface-panel">
                      <h3 className="h3-subheading">Cancel Order</h3>
                      <p className="caption">
                        Sends <code>PATCH /api/orders/:id</code> with <code>action: "CANCEL"</code>.
                      </p>
                      <div className="field">
                        <label htmlFor="cancel-reason">Cancellation reason (optional)</label>
                        <input
                          id="cancel-reason"
                          className="input"
                          type="text"
                          maxLength={1000}
                          value={cancelReason}
                          onChange={(e) => setCancelReason(e.target.value)}
                          placeholder="Reason..."
                        />
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={actionBusy}
                        onClick={() =>
                          runAction(
                            () =>
                              ordersApi.transition(orderDetail.id, {
                                action: 'CANCEL',
                                ...(cancelReason.trim() ? { reason: cancelReason.trim() } : {}),
                              }),
                            'Order cancelled.',
                          )
                        }
                      >
                        Cancel Order
                      </button>
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
