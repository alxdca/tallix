import { useEffect, useRef, useState } from 'react';
import { ApiError, updateBudgetReleases } from '../api';
import { useI18n } from '../contexts/I18nContext';
import { useFormatCurrency } from '../hooks/useFormatCurrency';
import type { BudgetGroup } from '../types';
import { getVariableBudget } from '../utils';
import { budgetGroupName, budgetItemName } from '../utils/budgetLabels';
import '../styles/budget-releases.css';

interface BudgetReleaseDialogProps {
  year: number;
  groups: BudgetGroup[];
  action: 'release' | 'restore';
  remainingBalance?: number;
  onDataChanged: () => void;
  onClose: () => void;
}

export default function BudgetReleaseDialog({
  year,
  groups,
  action,
  remainingBalance,
  onDataChanged,
  onClose,
}: BudgetReleaseDialogProps) {
  const { t } = useI18n();
  const format = useFormatCurrency();
  const dialog = useRef<HTMLDialogElement>(null);
  const restoring = action === 'restore';
  const expenses = groups
    .filter((group) => group.type === 'expense')
    .flatMap((group) => group.items.map((item) => ({ group, item, ...getVariableBudget(item) })));
  const overspent = expenses.filter(({ item, remaining }) => item.yearlyBudget > 0 && remaining < 0);
  const blocked = !restoring && overspent.length > 0;
  const rows = blocked
    ? overspent
    : expenses.filter(({ item, remaining }) => (restoring ? (item.releasedAmount ?? 0) > 0 : remaining > 0));
  const [selected, setSelected] = useState(() => new Set(rows.map(({ item }) => item.id)));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const chosen = rows.filter(({ item }) => selected.has(item.id));
  const total =
    chosen.reduce((sum, row) => sum + Math.round((restoring ? row.released : row.remaining) * 100), 0) / 100;

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  async function submit() {
    if (saving || blocked || !chosen.length) return;
    setSaving(true);
    setError('');
    try {
      await updateBudgetReleases(
        year,
        action,
        chosen.map(({ item, remaining }) => ({
          id: item.id,
          // Late expenses can reduce the displayed release without changing its stored limit.
          amount: restoring ? item.releasedAmount! : remaining,
        }))
      );
      await onDataChanged();
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setSelected(new Set());
        await onDataChanged();
        setError(t('planning.releaseChanged'));
      } else {
        setError(t('planning.releaseError'));
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="quick-fill-modal release-dialog"
      aria-labelledby="release-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) onClose();
      }}
    >
      <div className="quick-fill-header">
        <h3 id="release-title">
          {t(restoring ? 'planning.restore' : 'planning.release')} · {year}
        </h3>
        <button className="btn-close" aria-label={t('common.close')} onClick={onClose} disabled={saving}>
          ✕
        </button>
      </div>
      <div className="quick-fill-body">
        {blocked ? (
          <p role="alert">{t('planning.releaseBlocked')}</p>
        ) : (
          <p>{t(restoring ? 'planning.restoreHelp' : 'planning.releaseHelp')}</p>
        )}
        {error && !blocked && <p role="alert">{error}</p>}
        {rows.length > 0 && (
          <div className="release-table-scroll">
            <table>
              <thead>
                <tr>
                  <th>
                    {!blocked && (
                      <input
                        type="checkbox"
                        aria-label={t('planning.selectAll')}
                        disabled={saving}
                        checked={chosen.length === rows.length}
                        ref={(input) => {
                          if (input) input.indeterminate = chosen.length > 0 && chosen.length < rows.length;
                        }}
                        onChange={(event) =>
                          setSelected(new Set(event.target.checked ? rows.map(({ item }) => item.id) : []))
                        }
                      />
                    )}
                    {t('planning.category')}
                  </th>
                  <th>{t('planning.variable')}</th>
                  <th>{t('planning.spent')}</th>
                  <th>{t(blocked ? 'planning.overBy' : restoring ? 'planning.released' : 'planning.available')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ group, item, spent, remaining, released }) => (
                  <tr key={item.id}>
                    <td>
                      <label>
                        {!blocked && (
                          <input
                            type="checkbox"
                            disabled={saving}
                            checked={selected.has(item.id)}
                            onChange={(event) => {
                              const next = new Set(selected);
                              if (event.target.checked) next.add(item.id);
                              else next.delete(item.id);
                              setSelected(next);
                            }}
                          />
                        )}
                        <span>
                          {budgetItemName(item, t)}
                          <small>{budgetGroupName(group, t)}</small>
                        </span>
                      </label>
                    </td>
                    <td>{format(item.yearlyBudget, true)}</td>
                    <td>{format(spent, true)}</td>
                    <td className={blocked ? 'over-budget' : undefined}>
                      {format(restoring ? released : Math.abs(remaining), true)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!blocked && remainingBalance !== undefined && (
          <div className="release-preview">
            <span>{t('planning.projectedBalance')}</span>
            <span>
              {format(remainingBalance, true)} →{' '}
              <strong>{format(remainingBalance + (restoring ? -total : total), true)}</strong>
            </span>
          </div>
        )}
      </div>
      <div className="quick-fill-footer">
        <button className="btn-secondary" onClick={onClose} disabled={saving}>
          {t(blocked ? 'common.close' : 'common.cancel')}
        </button>
        {!blocked && (
          <button className="btn-primary" disabled={saving || !chosen.length} onClick={submit}>
            {saving
              ? t('common.saving')
              : t(restoring ? 'planning.confirmRestore' : 'planning.confirmRelease', { amount: format(total, true) })}
          </button>
        )}
      </div>
    </dialog>
  );
}
