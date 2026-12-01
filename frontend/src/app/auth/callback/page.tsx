'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '@/lib/auth';
import { AUTH_RETURN_PATH_KEY, authPageUrl, getAuthReturnPath } from '@/lib/auth-redirect';

function CallbackHandler() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { handleCognitoCallback } = useAuth();
  const [error, setError] = useState('');
  const [returnTo, setReturnTo] = useState('/account');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const nextPath = getAuthReturnPath(sessionStorage.getItem(AUTH_RETURN_PATH_KEY));
    setReturnTo(nextPath);
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const errorParam = searchParams.get('error');
    const errorDesc = searchParams.get('error_description');

    if (errorParam) {
      setError(errorDesc || errorParam);
      return;
    }
    if (!code) {
      setError('No authorization code received');
      return;
    }

    handleCognitoCallback(code, state)
      .then(() => {
        sessionStorage.removeItem(AUTH_RETURN_PATH_KEY);
        router.replace(nextPath);
      })
      .catch((err) => setError(err.message || 'Authentication failed'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  if (error) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center px-4">
        <div className="max-w-md w-full bg-bb-surface border border-bb-border rounded-2xl p-8 text-center">
          <h2 className="font-display text-xl font-bold text-bb-text mb-2">Sign in failed</h2>
          <p className="text-sm text-bb-text-secondary mb-6">{error}</p>
          <Link href={authPageUrl('/auth/sign-in', returnTo)} className="inline-block bg-bb-gold text-bb-ink font-semibold px-6 py-3 rounded-full">
            Try again
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-[60vh] flex items-center justify-center px-4">
      <p className="text-bb-text-secondary">Signing you in…</p>
    </div>
  );
}

export default function AuthCallbackPage() {
  return (
    <Suspense fallback={<div className="min-h-[60vh] flex items-center justify-center text-bb-text-secondary">Loading…</div>}>
      <CallbackHandler />
    </Suspense>
  );
}
