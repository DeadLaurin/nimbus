import { useState, type FormEvent } from 'react';
import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import {
  ArrowLeft,
  ArrowRight,
  CloudUpload,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  Layers,
  LoaderCircle,
  ShieldCheck,
  Sparkles,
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
    <div className="relative flex min-h-dvh flex-col overflow-hidden bg-background lg:flex-row">
      <div className="pointer-events-none absolute inset-0 opacity-[0.22] hairline-grid" aria-hidden="true" />
      <div className="relative hidden flex-1 flex-col justify-between px-6 py-7 sm:px-10 sm:py-10 lg:flex lg:px-14 lg:py-12">
        <div className="flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-lg shadow-black/30">
            <CloudUpload className="size-5" aria-hidden="true" />
          </span>
          <div>
            <p className="text-lg font-semibold tracking-tight">{bootstrap?.name || 'Nimbus'}</p>
            <p className="text-2xs font-bold uppercase tracking-[0.16em] text-muted-foreground">
              Self-hosted uploads
            </p>
          </div>
        </div>

        <div className="my-12 max-w-xl lg:my-0">
          <div className="inline-flex items-center gap-2 rounded-full border border-primary/20 bg-primary/10 px-2.5 py-1 text-2xs font-bold uppercase tracking-[0.14em] text-primary">
            <Sparkles className="size-3" aria-hidden="true" />
            Your files stay yours
          </div>
          <h1 className="mt-5 max-w-lg text-3xl font-bold tracking-tight sm:text-4xl">
            Every capture,
            <br />
            <span className="text-primary">hosted on your terms.</span>
          </h1>
          <p className="mt-4 max-w-md text-sm leading-relaxed text-muted-foreground sm:text-base">
            A private home for screenshots, clips, and files. Drop something in, share the link,
            and keep the storage under your own roof.
          </p>

          <div className="mt-7 grid max-w-lg gap-2 sm:grid-cols-3">
            <Feature icon={ShieldCheck} title="Private by default" text="No third-party cloud" />
            <Feature icon={Layers} title="Chunked uploads" text="Files of any size" />
            <Feature icon={Fingerprint} title="Passkeys + 2FA" text="Strong sign-in" />
          </div>

          <div className="mt-9 hidden max-w-lg lg:block">
            <div className="glass-card rounded-2xl p-2.5">
              <div className="flex items-center justify-between px-2 py-1.5">
                <span className="text-2xs font-bold uppercase tracking-[0.14em] text-muted-foreground">
                  Recent captures
                </span>
                <span className="flex items-center gap-1.5 text-2xs text-success">
                  <span className="size-1.5 rounded-full bg-success" />
                  Uploaded
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <PreviewCard tone="amber" label="Screenshot" />
                <PreviewCard tone="slate" label="Clip" />
                <PreviewCard tone="muted" label="Notes.md" />
              </div>
            </div>
          </div>
        </div>

        <p className="text-[10px] text-muted-foreground">
          Built for people who would rather own the server.
        </p>
      </div>

      <div className="relative flex w-full items-center justify-center border-t border-border/30 px-4 py-8 lg:w-[480px] lg:border-l lg:border-t-0 lg:px-10">
        <div className="w-full max-w-sm">
          <div className="mb-8 flex items-center gap-2.5 lg:hidden">
            <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-lg shadow-black/30">
              <CloudUpload className="size-5" aria-hidden="true" />
            </span>
            <div>
              <p className="text-lg font-semibold tracking-tight">{bootstrap?.name || 'Nimbus'}</p>
              <p className="text-2xs font-bold uppercase tracking-[0.16em] text-muted-foreground">
                Self-hosted uploads
              </p>
            </div>
          </div>

          {step === 'password' ? (
            <>
              <div className="mb-6">
                <p className="eyebrow text-primary">Welcome back</p>
                <h2 className="mt-2 text-xl font-bold tracking-tight">Sign in</h2>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  Use your account password, a passkey, or your authenticator.
                </p>
              </div>

              <form onSubmit={signIn} className="space-y-3.5">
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
                      className="absolute right-1 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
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

                <Button type="submit" className="mt-1 w-full" disabled={busy}>
                  {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
                  Sign in
                  {!busy ? <ArrowRight className="size-4" aria-hidden="true" /> : null}
                </Button>
              </form>

              {bootstrap?.passkeysAvailable ? (
                <>
                  <div className="my-4 flex items-center gap-3">
                    <span className="h-px flex-1 bg-border/50" />
                    <span className="text-2xs uppercase tracking-wider text-muted-foreground">or</span>
                    <span className="h-px flex-1 bg-border/50" />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    className="w-full"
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
                className="mb-5 inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <ArrowLeft className="size-3" aria-hidden="true" />
                Back to password
              </button>
              <div className="mb-5">
                <div className="grid size-10 place-items-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
                  <KeyRound className="size-5" aria-hidden="true" />
                </div>
                <h2 className="mt-3 text-xl font-bold tracking-tight">Two-factor verification</h2>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  Enter the six-digit code from your authenticator app.
                </p>
              </div>

              <form onSubmit={verifyTwoFactor} className="space-y-3.5">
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

                <Button type="submit" className="w-full" disabled={busy}>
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
                className="mt-4 w-full text-center text-2xs font-medium text-primary hover:underline"
              >
                {twoFactorMode === 'totp' ? 'Use a recovery code' : 'Use an authenticator code'}
              </button>
            </>
          )}

          <div className="mt-6 flex items-center justify-center gap-1.5 text-[10px] text-muted-foreground">
            <ShieldCheck className="size-3" aria-hidden="true" />
            Protected by your own Nimbus instance
          </div>
        </div>
      </div>
    </div>
  );
}

function Feature({
  icon: Icon,
  title,
  text,
}: {
  icon: typeof ShieldCheck;
  title: string;
  text: string;
}) {
  return (
    <div className="rounded-xl border border-border/40 bg-card/40 px-3 py-3">
      <Icon className="size-4 text-primary" aria-hidden="true" />
      <p className="mt-2 text-xs font-medium">{title}</p>
      <p className="mt-0.5 text-2xs text-muted-foreground">{text}</p>
    </div>
  );
}

function PreviewCard({ tone, label }: { tone: 'amber' | 'slate' | 'muted'; label: string }) {
  const toneClass = {
    amber: 'from-primary/20 to-primary/5 text-primary',
    slate: 'from-secondary/80 to-secondary/30 text-muted-foreground',
    muted: 'from-muted/60 to-muted/20 text-muted-foreground',
  }[tone];
  return (
    <div className="overflow-hidden rounded-lg border border-border/40 bg-background/40">
      <div className={`flex aspect-[4/3] items-center justify-center bg-gradient-to-br ${toneClass}`}>
        <CloudUpload className="size-5 opacity-80" aria-hidden="true" />
      </div>
      <div className="truncate border-t border-border/30 px-2 py-1.5 text-2xs text-muted-foreground">
        {label}
      </div>
    </div>
  );
}

function ErrorBox({ message }: { message: string }) {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
      {message}
    </div>
  );
}
