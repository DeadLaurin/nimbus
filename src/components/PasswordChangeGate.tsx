import { useState, type FormEvent } from 'react';
import { KeyRound, LoaderCircle, LogOut, ShieldCheck } from 'lucide-react';
import type { User } from '../lib/types';
import { ApiError } from '../lib/api';
import { Button, Input, Label } from './ui';

/**
 * Blocking screen shown while an account still has a pending password change.
 *
 * The API rejects every non-auth request with HTTP 428 in this state. Rendering
 * the normal app shell here made imported accounts look like their library was
 * empty, so the password change is surfaced as a dedicated step instead.
 */
export function PasswordChangeGate({
  user,
  siteName,
  onChangePassword,
  onLogout,
}: {
  user: User;
  siteName: string;
  onChangePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  onLogout: () => void;
}) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (newPassword.length < 8) {
      setError('The new password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('The new passwords do not match.');
      return;
    }
    if (newPassword === currentPassword) {
      setError('Choose a password different from the temporary one.');
      return;
    }
    setBusy(true);
    try {
      await onChangePassword(currentPassword, newPassword);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not update the password.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-10">
      <div className="w-full max-w-md">
        <div className="mb-5 flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-lg shadow-black/30">
            <KeyRound className="size-4" aria-hidden="true" />
          </span>
          <div>
            <p className="text-sm font-semibold tracking-tight">{siteName}</p>
            <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-muted-foreground">
              Password change required
            </p>
          </div>
        </div>

        <div className="glass-card rounded-2xl p-5">
          <h1 className="text-xl font-semibold tracking-tight">Set a new password</h1>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            {user.displayName || user.username}, this account still uses a temporary or
            administrator-set password. Change it to unlock your files, uploads, and the rest of
            this instance.
          </p>

          <form className="mt-5 space-y-3" onSubmit={submit}>
            <div>
              <Label htmlFor="gate-current-password">Current password</Label>
              <Input
                id="gate-current-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                required
                autoFocus
              />
            </div>
            <div>
              <Label htmlFor="gate-new-password" hint="8+ characters">
                New password
              </Label>
              <Input
                id="gate-new-password"
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                minLength={8}
                required
              />
            </div>
            <div>
              <Label htmlFor="gate-confirm-password">Confirm new password</Label>
              <Input
                id="gate-confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                minLength={8}
                required
              />
            </div>

            {error ? (
              <p className="rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2 text-2xs text-destructive">
                {error}
              </p>
            ) : null}

            <Button type="submit" className="w-full" disabled={busy}>
              {busy ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <ShieldCheck className="size-3.5" aria-hidden="true" />
              )}
              Save password and continue
            </Button>
          </form>

          <div className="mt-4 flex items-center justify-between border-t border-border/30 pt-3">
            <p className="text-2xs text-muted-foreground">
              Signed in as <span className="font-medium text-foreground">@{user.username}</span>
            </p>
            <Button type="button" variant="ghost" size="sm" onClick={onLogout} disabled={busy}>
              <LogOut className="size-3.5" aria-hidden="true" />
              Sign out
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
