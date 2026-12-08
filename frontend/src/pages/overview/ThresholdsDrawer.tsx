import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { queryKeys } from '../../lib/queryKeys';
import { apiErrorMessage, pushToast } from '../../lib/format';
import { Badge, Button, Skeleton } from '../../components/ui/primitives';
import { Drawer, Toggle } from '../../components/ui/overlays';

interface AlertRuleRow {
  id: number;
  name: string;
  rule_type: string;
  scope: string;
  severity: 'critical' | 'warning' | 'info';
  priority: 'P1' | 'P2' | 'P3';
  params: Record<string, unknown>;
  is_enabled: boolean;
  impact_note: string | null;
}

/**
 * Alert Thresholds drawer (DESIGN OV-30 / UA-14, FR-AL-08).
 * Backed by `GET /api/v1/alert-rules` and `PUT /api/v1/alert-rules/:id` (Admin edits; others read-only).
 */
export function ThresholdsDrawer({
  open,
  onClose,
  isAdmin,
  sensitivity,
}: {
  open: boolean;
  onClose: () => void;
  isAdmin: boolean;
  sensitivity: string;
}) {
  const qc = useQueryClient();
  const [editingId, setEditingId] = useState<number | null>(null);
  const [draftParams, setDraftParams] = useState<Record<string, string>>({});
  const [draftSev, setDraftSev] = useState<'critical' | 'warning' | 'info'>('warning');

  const rulesQ = useQuery({
    queryKey: queryKeys.alertRules,
    enabled: open,
    queryFn: async () => {
      const res = await api.get<{ items: AlertRuleRow[] }>('/api/v1/alert-rules');
      return res.data.items;
    },
  });

  const updateMut = useMutation({
    mutationFn: async ({ id, patch }: { id: number; patch: Record<string, unknown> }) => {
      const res = await api.put(`/api/v1/alert-rules/${id}`, patch);
      return res.data;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.alertRules });
      qc.invalidateQueries({ queryKey: queryKeys.overview });
      setEditingId(null);
      pushToast('Alert threshold rule updated.', 'success');
    },
    onError: (err) => pushToast(apiErrorMessage(err, 'Failed to update rule'), 'error'),
  });

  const startEdit = (rule: AlertRuleRow) => {
    setEditingId(rule.id);
    setDraftSev(rule.severity);
    const flat: Record<string, string> = {};
    for (const [k, v] of Object.entries(rule.params || {})) {
      flat[k] = String(v);
    }
    setDraftParams(flat);
  };

  const commitEdit = (rule: AlertRuleRow) => {
    const parsedParams: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(draftParams)) {
      const orig = rule.params?.[k];
      if (typeof orig === 'number') {
        const n = Number(v);
        if (!Number.isFinite(n)) {
          pushToast(`Invalid number for ${k}`, 'error');
          return;
        }
        parsedParams[k] = n;
      } else {
        parsedParams[k] = v;
      }
    }
    updateMut.mutate({ id: rule.id, patch: { severity: draftSev, params: parsedParams } });
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={560}
      dm="UA-14"
      title="Alert Thresholds & Rules"
      subtitle={`Active sensitivity preset: ${sensitivity.toUpperCase()} · ${isAdmin ? 'Admin editing enabled' : 'Read-only view'}`}
    >
      {rulesQ.isLoading && (
        <div style={{ display: 'grid', gap: 10 }}>
          <Skeleton height={58} />
          <Skeleton height={58} />
          <Skeleton height={58} />
        </div>
      )}
      {rulesQ.isError && (
        <div className="noc-alert-banner">Failed to load alert rules: {apiErrorMessage(rulesQ.error)}</div>
      )}
      {rulesQ.data && (
        <div style={{ display: 'grid', gap: 10 }}>
          {rulesQ.data.map((rule) => {
            const isEditing = editingId === rule.id;
            return (
              <div key={rule.id} className="noc-rule-card">
                <div className="noc-rule-card__top">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-primary)' }}>
                      {rule.name}
                    </div>
                    <div className="noc-mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                      {rule.rule_type} · {rule.priority} · scope: {rule.scope}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Badge tone={rule.severity}>{rule.severity.toUpperCase()}</Badge>
                    <Toggle
                      size="sm"
                      checked={rule.is_enabled}
                      disabled={!isAdmin || updateMut.isPending}
                      label={`Toggle ${rule.name}`}
                      onChange={(next) => updateMut.mutate({ id: rule.id, patch: { is_enabled: next } })}
                    />
                  </div>
                </div>

                {!isEditing ? (
                  <div className="noc-rule-card__params">
                    <div className="noc-mono" style={{ fontSize: 11.5, color: 'var(--accent-soft)' }}>
                      {Object.entries(rule.params || {})
                        .map(([k, v]) => `${k}: ${v}`)
                        .join(' · ') || 'No parameters'}
                    </div>
                    {isAdmin && (
                      <Button variant="ghost" style={{ height: 26, padding: '0 10px', fontSize: 11 }} onClick={() => startEdit(rule)}>
                        Edit
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="noc-rule-card__edit">
                    <div className="noc-form-grid">
                      <label className="noc-field">
                        <span className="noc-micro">Severity</span>
                        <select
                          className="noc-input noc-input--sm"
                          value={draftSev}
                          onChange={(e) => setDraftSev(e.target.value as 'critical' | 'warning' | 'info')}
                        >
                          <option value="critical">critical</option>
                          <option value="warning">warning</option>
                          <option value="info">info</option>
                        </select>
                      </label>
                      {Object.keys(draftParams).map((k) => (
                        <label key={k} className="noc-field">
                          <span className="noc-micro">{k}</span>
                          <input
                            className="noc-input noc-input--sm noc-mono"
                            value={draftParams[k]}
                            onChange={(e) => setDraftParams((prev) => ({ ...prev, [k]: e.target.value }))}
                          />
                        </label>
                      ))}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
                      <Button variant="ghost" style={{ height: 30 }} onClick={() => setEditingId(null)}>
                        Cancel
                      </Button>
                      <Button
                        variant="primary"
                        style={{ height: 30 }}
                        disabled={updateMut.isPending}
                        onClick={() => commitEdit(rule)}
                      >
                        Save Rule
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Drawer>
  );
}
