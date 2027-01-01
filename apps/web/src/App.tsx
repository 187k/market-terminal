import { lazy, Suspense, useEffect, useState } from 'react';
import type { SessionUser } from '@mip/core/types';
import { api } from './api';
import { DashboardPage } from './components/DashboardPage';
import { LoginPage } from './components/LoginPage';

/**
 * The Live tab on recorded data, for development only. The condition is a constant in a build, so the
 * preview and its recording are not part of the production bundle. It needs no session: the recording
 * holds only virtual trades and public prices.
 */
const LivePreview = import.meta.env.DEV ? lazy(() => import('./live/LivePreview')) : null;
const isPreview = () => LivePreview !== null && location.hash === '#/live-preview';

export function App() {
  const [preview, setPreview] = useState(isPreview);
  useEffect(() => {
    if (!LivePreview) return;
    const onChange = () => setPreview(isPreview());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  if (preview && LivePreview)
    return (
      <Suspense fallback={<div className="boot">Loading…</div>}>
        <LivePreview />
      </Suspense>
    );
  return <Session />;
}

function Session() {
  // undefined = still checking the session cookie
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);

  useEffect(() => {
    api.me().then(setUser, () => setUser(null));
  }, []);

  if (user === undefined) return <div className="boot">Loading…</div>;
  if (user === null) return <LoginPage onLogin={setUser} />;
  return <DashboardPage user={user} onLoggedOut={() => setUser(null)} />;
}
