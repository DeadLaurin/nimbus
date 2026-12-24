import { useState, type FormEvent } from 'react';
import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import {
  ArrowLeft,
  CloudUpload,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  LoaderCircle,
  ShieldCheck,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { Bootstrap, User } from '../lib/types';
import { Button, Input, Label } from './ui';

type LoginStep = 'password' | '2fa';
type TwoFactorMode = 'totp' | 'recovery';

export function Login({
  bootstrap,
  onLogin,
}: {
  bootstrap: Bootstrap | null;
  onLogin: (user: User) => void;
}) {
  const [step, setStep] = useState<LoginStep>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [challengeId, setChallengeId] = useState('');
  const [twoFactorMode, setTwoFactorMode] = useState<TwoFactorMode>('totp');
  const [code, setCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);

  async function signIn(event: FormEvent) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const result = await api.post<{
        user?: User;
        requires2fa?: boolean;
        challengeId?: string;
      }>('/api/auth/login', { username, password });
      if (result.requires2fa && result.challengeId) {
        setChallengeId(result.challengeId);
        setStep('2fa');
        setCode('');
        return;
      }
      if (result.user) onLogin(result.user);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not sign in');
    } finally {
      setBusy(false);
    }
  }

  async function verifyTwoFactor(event: FormEvent) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const result = await api.post<{ user: User }>('/api/auth/2fa/verify', {
        challengeId,
        code: twoFactorMode === 'totp' ? code : '',
        recoveryCode: twoFactorMode === 'recovery' ? recoveryCode : '',
      });
      onLogin(result.user);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Verification failed');
    } finally {
      setBusy(false);
    }
  }

  async function signInWithPasskey() {
    setError('');
    setPasskeyBusy(true);
    try {
      const begin = await api.post<{ options: PublicKeyCredentialRequestOptionsJSON; challengeId: string }>(
        '/api/auth/passkeys/authenticate/options',
        {},
      );
      const response = await startAuthentication({ optionsJSON: begin.options });
      const result = await api.post<{ user: User }>('/api/auth/passkeys/authenticate/verify', {
        challengeId: begin.challengeId,
        response,
      });
      onLogin(result.user);
    } catch (caught) {
      if (caught instanceof ApiError) setError(caught.message);
      else if (caught instanceof DOMException && caught.name === 'NotAllowedError') {
        setError('Passkey prompt was cancelled or timed out.');
      } else {
        setError(caught instanceof Error ? caught.message : 'Passkey sign-in failed.');
      }
    } finally {
      setPasskeyBusy(false);
    }
  }

  function backToPassword() {
    setStep('password');
    setChallengeId('');
    setCode('');
    setRecoveryCode('');
    setError('');
  }

  return (
    <div className="relative flex min-h-dvh items-center justify-center bg-background px-5 py-12">
      <div className="w-full max-w-[380px] rounded-2xl border border-border bg-card p-6 sm:p-8">
        <div className="mb-9 flex items-center gap-2.5">
          <span className="grid size-8 place-items-center rounded-[10px] bg-primary text-primary-foreground">
            <CloudUpload className="size-4" aria-hidden="true" />
          </span>
          <span className="text-[15px] font-medium tracking-[-0.025em]">
            {bootstrap?.name || 'Nimbus'}
          </span>
        </div>

        {step === 'password' ? (
          <>
            <div className="mb-7">
              <h2 className="text-[26px] font-normal leading-tight tracking-[-0.035em]">Sign in</h2>
            </div>

            <form onSubmit={signIn} className="space-y-4">
              <div>
                <Label htmlFor="username">Username</Label>
                <Input
                  id="username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder="owner"
                  autoComplete="username"
                  autoFocus
                  required
                />
              </div>
              <div>
                <Label htmlFor="password">Password</Label>
                <div className="relative">
                  <Input
                    id="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder="••••••••••"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    className="pr-10"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((shown) => !shown)}
                    className="absolute right-1 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? (
                      <EyeOff className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Eye className="size-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              {error ? <ErrorBox message={error} /> : null}

              <Button type="submit" size="lg" className="mt-1 w-full rounded-xl" disabled={busy}>
                {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
                Sign in
              </Button>
            </form>

            {bootstrap?.passkeysAvailable ? (
              <>
                <div className="my-5 flex items-center gap-3">
                  <span className="h-px flex-1 bg-border" />
                  <span className="text-[11px] text-muted-foreground">or</span>
                  <span className="h-px flex-1 bg-border" />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 w-full rounded-xl"
                  onClick={signInWithPasskey}
                  disabled={passkeyBusy}
                >
                  {passkeyBusy ? (
                    <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Fingerprint className="size-4" aria-hidden="true" />
                  )}
                  Sign in with a passkey
                </Button>
              </>
            ) : null}
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={backToPassword}
              className="mb-6 inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              Back to password
            </button>
            <div className="mb-6">
              <div className="grid size-10 place-items-center rounded-xl border border-border bg-background text-primary">
                <KeyRound className="size-5" aria-hidden="true" />
              </div>
              <h2 className="mt-5 text-[26px] font-normal leading-tight tracking-[-0.035em]">Two-factor verification</h2>
              <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
                Enter the six-digit code from your authenticator app
              </p>
            </div>

            <form onSubmit={verifyTwoFactor} className="space-y-4">
              {twoFactorMode === 'totp' ? (
                <div>
                  <Label htmlFor="totp">Authentication code</Label>
                  <Input
                    id="totp"
                    value={code}
                    onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    className="text-center font-mono text-lg tracking-[0.35em]"
                    maxLength={6}
                    autoFocus
                    required
                  />
                </div>
              ) : (
                <div>
                  <Label htmlFor="recovery-code">Recovery code</Label>
                  <Input
                    id="recovery-code"
                    value={recoveryCode}
                    onChange={(event) => setRecoveryCode(event.target.value.toUpperCase())}
                    placeholder="XXXX-XXXX-XXXX-XXXX"
                    autoComplete="one-time-code"
                    className="text-center font-mono"
                    autoFocus
                    required
                  />
                </div>
              )}

              {error ? <ErrorBox message={error} /> : null}

              <Button type="submit" size="lg" className="w-full rounded-xl" disabled={busy}>
                {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
                Verify and sign in
              </Button>
            </form>

            <button
              type="button"
              onClick={() => {
                setTwoFactorMode(twoFactorMode === 'totp' ? 'recovery' : 'totp');
                setError('');
              }}
              className="mt-4 w-full text-center text-xs font-medium text-primary underline-offset-4 hover:underline"
            >
              {twoFactorMode === 'totp' ? 'Use a recovery code' : 'Use an authenticator code'}
            </button>
          </>
        )}

        <div className="mt-8 flex items-center gap-1.5 border-t border-border pt-4 text-[11px] text-muted-foreground">
          <ShieldCheck className="size-3.5" aria-hidden="true" />
          Protected by your own Nimbus instance
        </div>
      </div>
    </div>
  );
}

function ErrorBox({ message }: { message: string }) {
  return (
    <div className="rounded-[10px] border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs leading-relaxed text-destructive">
      {message}
    </div>
  );
}
