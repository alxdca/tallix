import type { BudgetGroup, BudgetItem } from '../types';

type Translate = (key: string) => string;

// A renamed system item keeps its slug. Only translate the original seeded names.
export function budgetItemName(item: Pick<BudgetItem, 'slug' | 'name'>, t: Translate) {
  return item.slug === 'system-interest-income' && item.name === 'Interest income'
    ? t('budget.interestIncome')
    : item.name;
}

export function budgetGroupName(group: BudgetGroup, t: Translate) {
  return group.slug === 'system-income' && group.name === 'Income' ? t('budget.income') : group.name;
}

export function localizeBudgetGroups(groups: BudgetGroup[], t: Translate) {
  return groups.map((group) => ({
    ...group,
    name: budgetGroupName(group, t),
    items: group.items.map((item) => ({ ...item, storedName: item.name, name: budgetItemName(item, t) })),
  }));
}
