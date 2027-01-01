import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { updateItem, updateMonthlyValue } from '../api';
import { useI18n } from '../contexts/I18nContext';
import { useFormatCurrency } from '../hooks/useFormatCurrency';
import type { BudgetGroup, GroupType } from '../types';
import { getVariableBudget } from '../utils';
import { budgetGroupName, budgetItemName } from '../utils/budgetLabels';

import BudgetReleaseDialog from './BudgetReleaseDialog';

interface BudgetPlanningProps {
  remainingBalance?: number;
  year: number;
  groups: BudgetGroup[];
  months: string[];
  onDataChanged: () => void;
}

interface Section {
  type: GroupType;
  name: string;
  groups: BudgetGroup[];
}

// Organize groups into sections
function organizeSections(
  groups: BudgetGroup[],
  labels: { income: string; expense: string; savings: string }
): Section[] {
  const sections: Section[] = [
    { type: 'income', name: labels.income, groups: [] },
    { type: 'expense', name: labels.expense, groups: [] },
    { type: 'savings', name: labels.savings, groups: [] },
  ];

  groups.forEach((group) => {
    const section = sections.find((s) => s.type === group.type);
    if (section) {
      section.groups.push(group);
    }
  });

  return sections.filter((s) => s.groups.length > 0);
}

export default function BudgetPlanning({ year, groups, months, remainingBalance, onDataChanged }: BudgetPlanningProps) {
  const { t } = useI18n();
  const formatCurrency = useFormatCurrency();
  const [editingCell, setEditingCell] = useState<{ itemId: number; month: number } | null>(null);
  const [editingYearlyBudget, setEditingYearlyBudget] = useState<number | null>(null);
  const [editValue, setEditValue] = useState('');
  const [releaseAction, setReleaseAction] = useState<'release' | 'restore' | null>(null);
  const [saving, setSaving] = useState(false);
  const [expandedSections, setExpandedSections] = useState<Set<GroupType>>(new Set(['income', 'expense', 'savings']));
  const [expandedGroups, setExpandedGroups] = useState<Set<number>>(() => new Set(groups.map((g) => g.id)));
  const [quickFillItemId, setQuickFillItemId] = useState<number | null>(null);
  const [quickFillValue, setQuickFillValue] = useState('');
  const [quickFillMonths, setQuickFillMonths] = useState<Set<number>>(new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));

  const sections = useMemo(
    () =>
      organizeSections(groups, {
        income: t('budget.income'),
        expense: t('budget.expenses'),
        savings: t('budget.savings'),
      }),
    [groups, t]
  );

  // Expand new groups when they're added
  useEffect(() => {
    setExpandedGroups((prev) => {
      const newSet = new Set(prev);
      for (const g of groups) {
        newSet.add(g.id);
      }
      return newSet;
    });
  }, [groups]);

  const toggleSection = (type: GroupType) => {
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (next.has(type)) {
        next.delete(type);
      } else {
        next.add(type);
      }
      return next;
    });
  };

  const toggleGroup = (groupId: number) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  };

  const handleCellClick = (itemId: number, month: number, currentValue: number) => {
    setEditingYearlyBudget(null); // Close any yearly budget editing
    setEditingCell({ itemId, month });
    setEditValue(currentValue === 0 ? '' : currentValue.toString());
  };

  const handleYearlyBudgetClick = (itemId: number, currentValue: number) => {
    setEditingCell(null); // Close any monthly cell editing
    setEditingYearlyBudget(itemId);
    setEditValue(currentValue === 0 ? '' : currentValue.toString());
  };

  const handleSave = useCallback(async () => {
    if (!editingCell && editingYearlyBudget === null) return;

    const newValue = editValue === '' ? 0 : parseFloat(editValue);
    if (Number.isNaN(newValue)) {
      setEditingCell(null);
      setEditingYearlyBudget(null);
      return;
    }

    setSaving(true);
    try {
      if (editingCell) {
        await updateMonthlyValue(editingCell.itemId, editingCell.month, { budget: newValue });
      } else if (editingYearlyBudget !== null) {
        await updateItem(editingYearlyBudget, { yearlyBudget: newValue });
      }
      onDataChanged();
    } catch (error) {
      console.error('Failed to update budget:', error);
    } finally {
      setSaving(false);
      setEditingCell(null);
      setEditingYearlyBudget(null);
    }
  }, [editingCell, editingYearlyBudget, editValue, onDataChanged]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleSave();
    } else if (e.key === 'Escape') {
      setEditingCell(null);
      setEditingYearlyBudget(null);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      handleSave();
      // Move to next cell (only for monthly cells)
      if (editingCell) {
        const nextMonth = editingCell.month < 12 ? editingCell.month + 1 : 1;
        // Find the item to get its current value
        for (const section of sections) {
          for (const group of section.groups) {
            const item = group.items.find((i) => i.id === editingCell.itemId);
            if (item) {
              const nextValue = item.months[nextMonth - 1]?.budget || 0;
              handleCellClick(editingCell.itemId, nextMonth, nextValue);
              return;
            }
          }
        }
      }
    }
  };

  const handleQuickFill = useCallback(
    async (itemId: number) => {
      const value = parseFloat(quickFillValue);
      if (Number.isNaN(value)) return;

      setSaving(true);
      try {
        // Update all selected months
        const promises = Array.from(quickFillMonths).map((month) =>
          updateMonthlyValue(itemId, month, { budget: value })
        );
        await Promise.all(promises);
        onDataChanged();
        setQuickFillItemId(null);
        setQuickFillValue('');
        setQuickFillMonths(new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));
      } catch (error) {
        console.error('Failed to quick fill:', error);
      } finally {
        setSaving(false);
      }
    },
    [quickFillValue, quickFillMonths, onDataChanged]
  );

  const toggleQuickFillMonth = (month: number) => {
    setQuickFillMonths((prev) => {
      const next = new Set(prev);
      if (next.has(month)) {
        next.delete(month);
      } else {
        next.add(month);
      }
      return next;
    });
  };

  const getSectionColor = (type: GroupType) => {
    switch (type) {
      case 'income':
        return '#10b981';
      case 'expense':
        return '#ef4444';
      case 'savings':
        return '#3b82f6';
      default:
        return '#6b7280';
    }
  };

  const expenseItems = groups.filter((group) => group.type === 'expense').flatMap((group) => group.items);
  const hasReleases = expenseItems.some((item) => (item.releasedAmount ?? 0) > 0);
  const canReview = expenseItems.some((item) => item.yearlyBudget > 0 && getVariableBudget(item).remaining !== 0);

  function variableTotals(groups: BudgetGroup[]) {
    let yearly = 0;
    let remaining = 0;
    let released = 0;
    for (const group of groups) {
      for (const item of group.items) {
        const variable = getVariableBudget(item);
        yearly += item.yearlyBudget;
        remaining += variable.remaining;
        released += variable.released;
      }
    }
    return { yearly, remaining, released };
  }

  // Calculate monthly totals for a section
  const calculateSectionMonthlyTotals = (section: Section): number[] => {
    return Array(12)
      .fill(0)
      .map((_, i) => {
        return section.groups.reduce((total, group) => {
          return (
            total +
            group.items.reduce((itemTotal, item) => {
              return itemTotal + (item.months[i]?.budget || 0);
            }, 0)
          );
        }, 0);
      });
  };

  return (
    <div className="budget-planning-container budget-planning-compact">
      <div className="budget-planning-header release-toolbar">
        <div>
          <h2>{t('planning.title', { year })}</h2>
          <p className="budget-planning-subtitle">{t('planning.subtitle')}</p>
        </div>
        <div className="release-actions">
          {hasReleases && (
            <button className="btn-restore" disabled={saving} onClick={() => setReleaseAction('restore')}>
              {t('planning.restore')}
            </button>
          )}
          <button className="btn-primary" disabled={saving || !canReview} onClick={() => setReleaseAction('release')}>
            {t('planning.release')}
          </button>
        </div>
      </div>
      {releaseAction && (
        <BudgetReleaseDialog
          year={year}
          groups={groups}
          action={releaseAction}
          remainingBalance={remainingBalance}
          onDataChanged={onDataChanged}
          onClose={() => setReleaseAction(null)}
        />
      )}

      <div className="budget-planning-content">
        <div className="budget-planning-table-container">
          <table className="budget-planning-table">
            <thead>
              <tr>
                <th className="col-category sticky-col">{t('planning.category')}</th>
                <th className="col-actions" aria-label={t('planning.actions')} title={t('planning.actions')}>
                  <span aria-hidden="true">+</span>
                </th>
                <th className="col-annual">{t('planning.annualTotal')}</th>
                <th className="col-yearly">{t('planning.variable')}</th>
                <th className="col-yearly">{t('planning.released')}</th>
                <th className="col-remaining">{t('planning.remaining')}</th>
                {months.map((month, i) => (
                  <th key={i} className="col-month">
                    {month.slice(0, 3)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sections.map((section) => {
                const isExpanded = expandedSections.has(section.type);
                const sectionTotals = variableTotals(section.groups);
                const sectionMonthlyTotals = calculateSectionMonthlyTotals(section);
                const sectionColor = getSectionColor(section.type);
                const sectionGrandTotal = sectionMonthlyTotals.reduce(
                  (sum, amount) => sum + amount,
                  sectionTotals.yearly
                );

                return (
                  <React.Fragment key={section.type}>
                    {/* Section Header */}
                    <tr
                      className={`section-row section-${section.type}`}
                      style={{ '--section-color': sectionColor } as React.CSSProperties}
                    >
                      <td className="category-cell sticky-col section-name" onClick={() => toggleSection(section.type)}>
                        <span className={`chevron ${!isExpanded ? 'collapsed' : ''}`}>▼</span>
                        {section.name}
                      </td>
                      <td className="actions-cell"></td>
                      <td className="annual-total">{formatCurrency(sectionGrandTotal, true)}</td>
                      <td className="yearly-budget-total">{formatCurrency(sectionTotals.yearly)}</td>
                      <td className="yearly-budget-total">{formatCurrency(sectionTotals.released)}</td>
                      <td className="remaining-budget-total">{formatCurrency(sectionTotals.remaining)}</td>
                      {sectionMonthlyTotals.map((total, i) => (
                        <td key={i} className="month-total">
                          {formatCurrency(total)}
                        </td>
                      ))}
                    </tr>

                    {/* Groups and Items */}
                    {isExpanded &&
                      section.groups.map((group) => {
                        const isGroupExpanded = expandedGroups.has(group.id);
                        const groupMonthlyTotal = group.items.reduce(
                          (total, item) => total + item.months.reduce((m, v) => m + v.budget, 0),
                          0
                        );
                        const groupTotals = variableTotals([group]);
                        const groupGrandTotal = groupMonthlyTotal + groupTotals.yearly;
                        const groupMonthlyTotals = Array(12)
                          .fill(0)
                          .map((_, i) => group.items.reduce((total, item) => total + (item.months[i]?.budget || 0), 0));

                        return (
                          <React.Fragment key={group.id}>
                            {/* Group Header */}
                            <tr className="group-row">
                              <td className="category-cell sticky-col group-name" onClick={() => toggleGroup(group.id)}>
                                <span className={`chevron ${!isGroupExpanded ? 'collapsed' : ''}`}>▼</span>
                                {budgetGroupName(group, t)}
                              </td>
                              <td className="actions-cell"></td>
                              <td className="annual-total group-total">{formatCurrency(groupGrandTotal, true)}</td>
                              <td className="yearly-budget-total group-total">{formatCurrency(groupTotals.yearly)}</td>
                              <td className="yearly-budget-total group-total">
                                {formatCurrency(groupTotals.released)}
                              </td>
                              <td className="remaining-budget-total group-total">
                                {formatCurrency(groupTotals.remaining)}
                              </td>
                              {groupMonthlyTotals.map((total, i) => (
                                <td key={i} className="month-total group-total">
                                  {formatCurrency(total)}
                                </td>
                              ))}
                            </tr>

                            {/* Items */}
                            {isGroupExpanded &&
                              group.items.map((item) => {
                                const itemMonthlyTotal = item.months.reduce((m, v) => m + v.budget, 0);
                                const itemGrandTotal = itemMonthlyTotal + (item.yearlyBudget || 0);
                                const itemYearlyBudget = item.yearlyBudget || 0;
                                const { remaining: itemRemainingBudget, released } = getVariableBudget(item);
                                const itemRemainingPercent =
                                  itemYearlyBudget > 0 ? Math.round((itemRemainingBudget / itemYearlyBudget) * 100) : 0;
                                const isQuickFilling = quickFillItemId === item.id;
                                const isEditingYearly = editingYearlyBudget === item.id;

                                // Color class based on remaining budget percentage
                                let remainingColorClass = '';
                                if (itemYearlyBudget > 0) {
                                  if (itemRemainingPercent > 50) {
                                    remainingColorClass = 'healthy';
                                  } else if (itemRemainingPercent >= 20) {
                                    remainingColorClass = 'warning';
                                  } else {
                                    remainingColorClass = 'critical';
                                  }
                                }

                                return (
                                  <tr key={item.id} className="item-row">
                                    <td className="category-cell sticky-col item-name">{budgetItemName(item, t)}</td>
                                    <td className="actions-cell">
                                      {isQuickFilling ? (
                                        <div className="quick-fill-inline">
                                          <button
                                            className="btn-icon cancel"
                                            onClick={() => setQuickFillItemId(null)}
                                            title={t('common.cancel')}
                                          >
                                            ✕
                                          </button>
                                        </div>
                                      ) : (
                                        <button
                                          className="btn-icon quick-fill"
                                          onClick={() => {
                                            setQuickFillItemId(item.id);
                                            // Pre-fill with current first non-zero value or empty
                                            const firstNonZero = item.months.find((m) => m.budget > 0);
                                            setQuickFillValue(firstNonZero ? firstNonZero.budget.toString() : '');
                                          }}
                                          title={t('planning.quickFill')}
                                        >
                                          <svg
                                            width="16"
                                            height="16"
                                            viewBox="0 0 24 24"
                                            fill="none"
                                            stroke="currentColor"
                                            strokeWidth="2"
                                          >
                                            <path d="M12 5v14M5 12h14" />
                                          </svg>
                                        </button>
                                      )}
                                    </td>
                                    <td className="annual-total item-total">{formatCurrency(itemGrandTotal)}</td>
                                    <td className="yearly-budget-cell">
                                      {isEditingYearly ? (
                                        <input
                                          type="number"
                                          className="budget-input yearly"
                                          value={editValue}
                                          onChange={(e) => setEditValue(e.target.value)}
                                          onBlur={handleSave}
                                          onKeyDown={handleKeyDown}
                                          disabled={saving}
                                          // biome-ignore lint/a11y/noAutofocus: intentional UX - focus on edit
                                          autoFocus
                                        />
                                      ) : (
                                        <span
                                          className={`budget-value yearly ${(item.yearlyBudget || 0) === 0 ? 'zero' : ''}`}
                                          onClick={() => handleYearlyBudgetClick(item.id, item.yearlyBudget || 0)}
                                        >
                                          {formatCurrency(item.yearlyBudget || 0)}
                                        </span>
                                      )}
                                    </td>
                                    <td className="yearly-budget-cell released-amount">{formatCurrency(released)}</td>
                                    <td className={`remaining-budget-cell ${remainingColorClass}`}>
                                      {itemYearlyBudget > 0 ? (
                                        <div className="remaining-content">
                                          <span className="remaining-percent-badge">{itemRemainingPercent}%</span>
                                          <span className="remaining-amount">
                                            {formatCurrency(itemRemainingBudget, true)}
                                          </span>
                                        </div>
                                      ) : (
                                        '–'
                                      )}
                                    </td>
                                    {item.months.map((monthValue, i) => {
                                      const isEditing = editingCell?.itemId === item.id && editingCell?.month === i + 1;

                                      return (
                                        <td key={i} className="month-cell">
                                          {isEditing ? (
                                            <input
                                              type="number"
                                              className="budget-input"
                                              value={editValue}
                                              onChange={(e) => setEditValue(e.target.value)}
                                              onBlur={handleSave}
                                              onKeyDown={handleKeyDown}
                                              disabled={saving}
                                              // biome-ignore lint/a11y/noAutofocus: intentional UX - focus on edit
                                              autoFocus
                                            />
                                          ) : (
                                            <span
                                              className={`budget-value ${monthValue.budget === 0 ? 'zero' : ''}`}
                                              onClick={() => handleCellClick(item.id, i + 1, monthValue.budget)}
                                            >
                                              {formatCurrency(monthValue.budget)}
                                            </span>
                                          )}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                );
                              })}
                          </React.Fragment>
                        );
                      })}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Quick Fill Modal */}
      {quickFillItemId && (
        <div className="quick-fill-modal-overlay" onClick={() => setQuickFillItemId(null)}>
          <div className="quick-fill-modal" onClick={(e) => e.stopPropagation()}>
            <div className="quick-fill-header">
              <h3>{t('planning.quickFillTitle')}</h3>
              <button className="btn-close" onClick={() => setQuickFillItemId(null)}>
                ✕
              </button>
            </div>
            <div className="quick-fill-body">
              <div className="quick-fill-amount">
                <label>{t('planning.monthlyAmount')}</label>
                <input
                  type="number"
                  value={quickFillValue}
                  onChange={(e) => setQuickFillValue(e.target.value)}
                  placeholder="0.00"
                />
              </div>
              <div className="quick-fill-months">
                <label>{t('planning.months')}</label>
                <div className="month-toggles">
                  {months.map((month, i) => (
                    <button
                      key={i}
                      className={`month-toggle ${quickFillMonths.has(i + 1) ? 'active' : ''}`}
                      onClick={() => toggleQuickFillMonth(i + 1)}
                    >
                      {month.slice(0, 3)}
                    </button>
                  ))}
                </div>
                <div className="month-presets">
                  <button
                    className="preset-btn"
                    onClick={() => setQuickFillMonths(new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]))}
                  >
                    {t('planning.all')}
                  </button>
                  <button className="preset-btn" onClick={() => setQuickFillMonths(new Set())}>
                    {t('planning.none')}
                  </button>
                  <button className="preset-btn" onClick={() => setQuickFillMonths(new Set([1, 2, 3, 4, 5, 6]))}>
                    {t('planning.semester1')}
                  </button>
                  <button className="preset-btn" onClick={() => setQuickFillMonths(new Set([7, 8, 9, 10, 11, 12]))}>
                    {t('planning.semester2')}
                  </button>
                  <button className="preset-btn" onClick={() => setQuickFillMonths(new Set([1, 4, 7, 10]))}>
                    {t('planning.quarter')}
                  </button>
                </div>
              </div>
            </div>
            <div className="quick-fill-footer">
              <button className="btn-secondary" onClick={() => setQuickFillItemId(null)}>
                {t('planning.cancel')}
              </button>
              <button
                className="btn-primary"
                onClick={() => handleQuickFill(quickFillItemId)}
                disabled={saving || !quickFillValue || quickFillMonths.size === 0}
              >
                {saving ? t('planning.applying') : t('planning.apply')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
