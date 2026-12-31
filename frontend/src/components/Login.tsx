import { useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { useI18n } from '../contexts/I18nContext';
import { getErrorMessage } from '../utils/errorMessages';

export default function Login() {
  const { login } = useAuth();
  const { t } = useI18n();
  const [demoMode, setDemoMode] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    const fetchSetupStatus = async () => {
      try {
        // Use relative URL in production (proxied by nginx) or VITE_API_URL in dev
        const apiUrl = import.meta.env.VITE_API_URL || '';
        const response = await fetch(`${apiUrl}/api/auth/setup`);
        if (!response.ok) {
          return;
        }
        const data = (await response.json()) as { demoMode: boolean };
        setDemoMode(data.demoMode);

        // Prefill credentials in demo mode
        if (data.demoMode) {
          setEmail('demo@tallix.org');
          setPassword('demo');
        }
      } catch {
        // Sign-in remains available if the demo status check fails.
      }
    };

    fetchSetupStatus();
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);

    try {
      await login(email, password);
    } catch (err) {
      setError(getErrorMessage(err, t));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="login-container">
      <div className="login-card">
        <div className="login-header">
          <h1 className="login-logo">Tallix</h1>
          <p className="login-subtitle">{t('login.signIn')}</p>
        </div>

        <form onSubmit={handleSubmit} className="login-form">
          <div className="form-group">
            <label htmlFor="email">{t('login.email')}</label>
            <input
              type="email"
              id="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t('login.emailPlaceholder')}
              required
              autoComplete="email"
              readOnly={demoMode}
            />
          </div>

          <div className="form-group">
            <label htmlFor="password">{t('login.password')}</label>
            <input
              type="password"
              id="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t('login.passwordPlaceholder')}
              required
              autoComplete="current-password"
              readOnly={demoMode}
            />
          </div>

          {error && <div className="login-error">{error}</div>}

          <button type="submit" className="login-button" disabled={isLoading}>
            {isLoading ? t('login.loading') : t('login.signInAction')}
          </button>

          {demoMode && (
            <div className="demo-info">
              <p className="demo-info-title">Demo Mode</p>
              <p className="demo-info-text">
                Username: <strong>demo@tallix.org</strong>
              </p>
              <p className="demo-info-text">
                Password: <strong>demo</strong>
              </p>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
