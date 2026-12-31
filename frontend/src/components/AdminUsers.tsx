import { type FormEvent, useEffect, useState } from 'react';
import { createUser, deleteUser, fetchUsers, type ManagedUser, resetUserPassword } from '../api';
import { useI18n } from '../contexts/I18nContext';
import { getErrorMessage } from '../utils/errorMessages';
import ConfirmDialog from './ConfirmDialog';

type Action = { type: 'add' } | { type: 'reset' | 'delete'; user: ManagedUser };

interface AdminUsersProps {
  currentUserId: string;
  onUserDeleted: (userId: string) => void;
}

export default function AdminUsers({ currentUserId, onUserDeleted }: AdminUsersProps) {
  const { t } = useI18n();
  const [users, setUsers] = useState<ManagedUser[] | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  useEffect(() => {
    if (users || error) return;
    let ignore = false;
    fetchUsers()
      .then((list) => {
        if (!ignore) setUsers(list.filter((user) => !user.isAdmin && user.id !== currentUserId));
      })
      .catch((err) => {
        if (!ignore) setError(getErrorMessage(err, t));
      });
    return () => {
      ignore = true;
    };
  }, [currentUserId, error, users, t]);

  function select(next: Action | null) {
    setError('');
    setSuccess('');
    setAction(next);
  }

  async function save(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (!users || !action || pending) return;
    setError('');
    setPending(true);
    try {
      if (action.type === 'delete') {
        setAction(null);
        await deleteUser(action.user.id);
        onUserDeleted(action.user.id);
        setUsers(users.filter((user) => user.id !== action.user.id));
        setSuccess(t('adminUsers.deleted', { email: action.user.email }));
      } else if (event) {
        const data = new FormData(event.currentTarget);
        const password = String(data.get('password'));
        if (password !== data.get('confirm')) {
          setError(t('userSettings.passwordMismatch'));
          return;
        }
        if (password.length < 8) {
          setError(t('errors.AUTH_PASSWORD_MIN'));
          return;
        }
        if (action.type === 'add') {
          const email = String(data.get('email')).trim();
          const name = String(data.get('name')).trim();
          const user = await createUser(email, password, name || undefined);
          setUsers([...users, user]);
          setSuccess(t('adminUsers.created', { email: user.email }));
        } else {
          await resetUserPassword(action.user.id, password);
          setSuccess(t('adminUsers.passwordReset', { email: action.user.email }));
        }
        setAction(null);
      }
    } catch (err) {
      setError(getErrorMessage(err, t));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="user-settings-section admin-users">
      <h3 className="section-title">
        <span className="section-indicator"></span>
        {t('adminUsers.title')}
      </h3>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {success && (
        <p role="status" className="form-success">
          {success}
        </p>
      )}
      {!users ? (
        error ? (
          <button type="button" className="btn-text" onClick={() => setError('')}>
            {t('common.retry')}
          </button>
        ) : (
          <p>{t('common.loading')}</p>
        )
      ) : action && action.type !== 'delete' ? (
        <form className="password-form" onSubmit={save}>
          {action.type === 'add' ? (
            <>
              <div className="form-group">
                <label htmlFor="admin-email">{t('userSettings.email')}</label>
                <input
                  id="admin-email"
                  name="email"
                  type="email"
                  autoComplete="off"
                  required
                  maxLength={255}
                  disabled={pending}
                />
              </div>
              <div className="form-group">
                <label htmlFor="admin-name">{t('adminUsers.name')}</label>
                <input id="admin-name" name="name" type="text" autoComplete="off" maxLength={255} disabled={pending} />
              </div>
            </>
          ) : (
            <strong>{t('adminUsers.resetFor', { email: action.user.email })}</strong>
          )}
          <div className="form-group">
            <label htmlFor="admin-password">{t('userSettings.newPassword')}</label>
            <input
              id="admin-password"
              name="password"
              type="password"
              autoComplete="new-password"
              placeholder={t('adminUsers.passwordHint')}
              minLength={8}
              required
              disabled={pending}
            />
          </div>
          <div className="form-group">
            <label htmlFor="admin-confirm">{t('userSettings.confirmNewPassword')}</label>
            <input
              id="admin-confirm"
              name="confirm"
              type="password"
              autoComplete="new-password"
              minLength={8}
              required
              disabled={pending}
            />
          </div>
          <button type="submit" className="btn-primary" disabled={pending}>
            {t(pending ? 'common.saving' : action.type === 'add' ? 'adminUsers.add' : 'adminUsers.reset')}
          </button>
          <button type="button" className="btn-text" disabled={pending} onClick={() => select(null)}>
            {t('common.cancel')}
          </button>
        </form>
      ) : (
        <>
          <button type="button" className="btn-primary" disabled={pending} onClick={() => select({ type: 'add' })}>
            {t('adminUsers.add')}
          </button>
          {users.length === 0 && <p>{t('adminUsers.empty')}</p>}
          <ul className="user-settings-budget-list">
            {users.map((user) => (
              <li className="user-settings-budget-row" key={user.id}>
                <div className="user-settings-budget-details">
                  <span className="user-info-value">{user.email}</span>
                  {user.name && <span className="user-settings-budget-current">{user.name}</span>}
                </div>
                <button
                  type="button"
                  className="btn-text"
                  aria-label={t('adminUsers.resetFor', { email: user.email })}
                  disabled={pending}
                  onClick={() => select({ type: 'reset', user })}
                >
                  {t('adminUsers.reset')}
                </button>
                <button
                  type="button"
                  className="btn-danger"
                  aria-label={t('adminUsers.deleteFor', { email: user.email })}
                  disabled={pending}
                  onClick={() => select({ type: 'delete', user })}
                >
                  {t('common.delete')}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {action?.type === 'delete' && (
        <ConfirmDialog
          isOpen
          title={t('adminUsers.delete')}
          message={t('adminUsers.confirmDelete', { email: action.user.email })}
          confirmLabel={t('adminUsers.delete')}
          onCancel={() => select(null)}
          onConfirm={() => save()}
        />
      )}
    </section>
  );
}
