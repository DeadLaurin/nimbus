import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, Check, CloudUpload, KeyRound, LoaderCircle, ShieldCheck, UserRound } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { Bootstrap, User } from '../lib/types';
import { Button, Input, Label } from '../components/ui';

interface InviteInfo {
  valid: boolean;
  reason: string | null;
  siteName: string;
  expiresAt: string | null;
  remaining: number | null;
}

export function RegisterPage({
  code,
  bootstrap,
  onRegistered,
  onHome,
}: {
  code: string;
  bootstrap: Bootstrap | null;
  onRegistered: (user: User) => void;
  onHome: () => void;
}) {
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api
      .get<InviteInfo>(`/api/invites/${encodeURIComponent(code)}`)
      .then(setInvite)
      .catch((caught) => {
        setInvite({
          valid: false,
          reason: caught instanceof ApiError ? caught.message : 'Invite not found',
          siteName: bootstrap?.name || 'Nimbus',
          expiresAt: null,
          remaining: null,
        });
      })
      .finally(() => setLoading(false));
  }, [code, bootstrap?.name]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (password.length < 10) {
      setError('Use at least 10 characters for the password.');
      return;
    }
    if (password !== confirm) {
      setError('The passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      const result = await api.post<{ user: User }>(`/api/invites/${encodeURIComponent(code)}/register`, {
        username: username.trim(),
        displayName: displayName.trim(),
        email: email.trim(),
        password,
      });
      onRegistered(result.user);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not create the account.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-hidden bg-background px-4 py-8">
      <div className="pointer-events-none absolute inset-0 opacity-[0.2] hairline-grid" aria-hidden="true" />
      <div className="relative w-full max-w-md">
        <button
          type="button"
          onClick={onHome}
          className="mb-5 inline-flex items-center gap-1.5 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="size-3" aria-hidden="true" />
          Back to {(invite?.siteName || bootstrap?.name) || 'Nimbus'}
        </button>
        <div className="mb-5 flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-lg shadow-black/30">
            <CloudUpload className="size-5" aria-hidden="true" />
          </span>
          <div>
            <p className="text-lg font-semibold tracking-tight">{invite?.siteName || bootstrap?.name || 'Nimbus'}</p>
            <p className="text-2xs font-bold uppercase tracking-[0.16em] text-muted-foreground">Invite registration</p>
          </div>
        </div>

        <div className="glass-card rounded-2xl p-5 sm:p-6">
          {loading ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              Checking invite…
            </div>
          ) : !invite?.valid ? (
            <div className="py-4 text-center">
              <div className="mx-auto grid size-12 place-items-center rounded-2xl border border-warning/25 bg-warning/10 text-warning">
                <ShieldCheck className="size-6" aria-hidden="true" />
              </div>
              <h1 className="mt-4 text-lg font-bold tracking-tight">Invite unavailable</h1>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {invite?.reason || 'This invite is invalid or has expired.'}
              </p>
              <Button className="mt-5" onClick={onHome}>
                Go to Nimbus
                <ArrowRight className="size-4" aria-hidden="true" />
              </Button>
            </div>
          ) : (
            <>
              <div className="mb-4 flex items-start gap-2 rounded-xl border border-primary/15 bg-primary/[0.06] p-3">
                <KeyRound className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  This invite {invite.remaining === null ? 'can be used multiple times' : `has ${invite.remaining} use${invite.remaining === 1 ? '' : 's'} left`}.
                  Create your account to start uploading.
                </p>
              </div>
              <form onSubmit={submit} className="space-y-3">
                <div>
                  <Label htmlFor="reg-username">Username</Label>
                  <Input id="reg-username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" autoFocus required />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <Label htmlFor="reg-display" hint="Optional">Display name</Label>
                    <Input id="reg-display" value={displayName} onChange={(event) => setDisplayName(event.target.value)} autoComplete="name" />
                  </div>
                  <div>
                    <Label htmlFor="reg-email" hint="Optional">Email</Label>
                    <Input id="reg-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" />
                  </div>
                </div>
                <div>
                  <Label htmlFor="reg-password" hint="10+ characters">Password</Label>
                  <Input id="reg-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" minLength={10} required />
                </div>
                <div>
                  <Label htmlFor="reg-confirm">Confirm password</Label>
                  <Input id="reg-confirm" type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" minLength={10} required />
                </div>
                {error ? <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p> : null}
                <Button type="submit" className="w-full" disabled={busy || !username.trim()}>
                  {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />}
                  Create account
                </Button>
              </form>
              <p className="mt-3 text-center text-2xs text-muted-foreground">
                By creating an account you agree to this instance's storage and conduct rules.
              </p>
            </>
          )}
        </div>
        <p className="mt-4 flex items-center justify-center gap-1.5 text-[10px] text-muted-foreground">
          <UserRound className="size-3" aria-hidden="true" />
          Self-hosted on {(invite?.siteName || bootstrap?.name) || 'Nimbus'}
        </p>
      </div>
    </div>
  );
}
