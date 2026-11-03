import { useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CloudUpload,
  Globe2,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  Server,
  ShieldCheck,
  Sparkles,
  UserRound,
  Zap,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { Bootstrap, User } from '../lib/types';
import { cn } from '../lib/utils';
import { Badge, Button, Input, Label } from './ui';

type CaddyMode = 'none' | 'managed';

interface SetupResult {
  user: User;
  caddy: { ok?: boolean; error?: string } | null;
  siteUrl: string;
}

export function SetupWizard({
  bootstrap,
  onComplete,
}: {
  bootstrap: Bootstrap | null;
  onComplete: (user: User) => void;
}) {
  const [step, setStep] = useState(0);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [siteName, setSiteName] = useState(bootstrap?.name || 'Nimbus');
  const [siteUrl, setSiteUrl] = useState(bootstrap?.siteUrl || window.location.origin);
  const [caddyMode, setCaddyMode] = useState<CaddyMode>('none');
  const [caddyDomain, setCaddyDomain] = useState('');
  const [caddyEmail, setCaddyEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<SetupResult | null>(null);

  function next(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (step === 0) {
      if (username.trim().length < 3) {
        setError('Choose a username with at least 3 characters.');
        return;
      }
      if (password.length < 10) {
        setError('Use a password with at least 10 characters.');
        return;
      }
      if (password !== confirm) {
        setError('The passwords do not match.');
        return;
      }
      setStep(1);
      return;
    }
    if (step === 1) {
      if (!siteName.trim()) {
        setError('Give this instance a name.');
        return;
      }
      if (caddyMode === 'managed' && !caddyDomain.trim()) {
        setError('Enter the domain for managed Caddy.');
        return;
      }
      setStep(2);
    }
  }

  async function finish() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const payload = {
        username: username.trim(),
        displayName: displayName.trim(),
        email: email.trim(),
        password,
        siteName: siteName.trim(),
        siteUrl: caddyMode === 'managed' ? `https://${caddyDomain.trim()}` : siteUrl.trim(),
        caddyMode,
        caddyDomain: caddyMode === 'managed' ? caddyDomain.trim() : '',
        caddyEmail: caddyMode === 'managed' ? caddyEmail.trim() : '',
      };
      const setup = await api.post<SetupResult>('/api/setup', payload);
      setResult(setup);
      setStep(3);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Setup could not be completed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative flex min-h-dvh flex-col overflow-hidden bg-background">
      <div className="pointer-events-none absolute inset-0 opacity-[0.18] hairline-grid" aria-hidden="true" />
      <header className="relative flex items-center justify-between px-5 py-5 sm:px-10">
        <div className="flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-lg shadow-black/30">
            <CloudUpload className="size-5" aria-hidden="true" />
          </span>
          <div>
            <p className="text-base font-semibold tracking-tight">{bootstrap?.name || 'Nimbus'}</p>
            <p className="text-2xs font-bold uppercase tracking-[0.16em] text-muted-foreground">
              First-run setup
            </p>
          </div>
        </div>
        <Badge variant="outline">
          <ShieldCheck className="size-3" aria-hidden="true" />
          {bootstrap?.version ? `v${bootstrap.version}` : 'Secure setup'}
        </Badge>
      </header>

      <main className="relative mx-auto flex w-full max-w-5xl flex-1 items-center px-4 py-6 sm:px-6">
        <div className="grid w-full gap-6 lg:grid-cols-[minmax(0,.8fr)_minmax(0,1.2fr)] lg:items-center">
          <div className="hidden lg:block">
            <div className="inline-flex items-center gap-2 rounded-full border border-primary/20 bg-primary/10 px-2.5 py-1 text-2xs font-bold uppercase tracking-[0.14em] text-primary">
              <Sparkles className="size-3" aria-hidden="true" />
              A clean slate
            </div>
            <h1 className="mt-5 max-w-sm text-3xl font-bold tracking-tight">
              Your server.
              <br />
              <span className="text-primary">Your rules.</span>
            </h1>
            <p className="mt-4 max-w-sm text-sm leading-relaxed text-muted-foreground">
              Create the owner account, choose how Nimbus is served, and start with a workspace
              that is entirely yours. There is no demo data and no seeded content.
            </p>
            <div className="mt-8 space-y-3">
              <SetupFeature icon={UserRound} title="Owner account" text="One administrator, more users later." />
              <SetupFeature icon={Globe2} title="Your domain" text="Managed Caddy or your own proxy." />
              <SetupFeature icon={LockKeyhole} title="Private from day one" text="Passkeys and 2FA available after setup." />
            </div>
          </div>

          <div className="glass-card rounded-2xl p-4 sm:p-6">
            {step < 3 ? (
              <div className="mb-5 flex items-center gap-2">
                {[0, 1, 2].map((index) => (
                  <div key={index} className="flex flex-1 items-center gap-2">
                    <span
                      className={cn(
                        'grid size-6 shrink-0 place-items-center rounded-full border text-[10px] font-bold',
                        index < step
                          ? 'border-success/30 bg-success/15 text-success'
                          : index === step
                            ? 'border-primary/30 bg-primary/15 text-primary'
                            : 'border-border/50 bg-secondary/50 text-muted-foreground',
                      )}
                    >
                      {index < step ? <Check className="size-3" aria-hidden="true" /> : index + 1}
                    </span>
                    <span
                      className={cn(
                        'hidden text-2xs font-medium sm:block',
                        index === step ? 'text-foreground' : 'text-muted-foreground',
                      )}
                    >
                      {['Account', 'Serving', 'Review'][index]}
                    </span>
                    {index < 2 ? <span className="h-px flex-1 bg-border/40" /> : null}
                  </div>
                ))}
              </div>
            ) : null}

            {step === 0 ? (
              <form onSubmit={next} className="space-y-3.5">
                <div>
                  <p className="eyebrow text-primary">Step 1</p>
                  <h2 className="mt-1 text-lg font-bold tracking-tight">Create the owner account</h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    This account can manage users, quotas, reports, backups, and updates.
                  </p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <Label htmlFor="setup-username">Username</Label>
                    <Input
                      id="setup-username"
                      value={username}
                      onChange={(event) => setUsername(event.target.value)}
                      placeholder="owner"
                      autoComplete="username"
                      autoFocus
                      required
                    />
                  </div>
                  <div>
                    <Label htmlFor="setup-display-name" hint="Optional">
                      Display name
                    </Label>
                    <Input
                      id="setup-display-name"
                      value={displayName}
                      onChange={(event) => setDisplayName(event.target.value)}
                      placeholder="Alex"
                      autoComplete="name"
                    />
                  </div>
                </div>
                <div>
                  <Label htmlFor="setup-email" hint="Optional">
                    Email
                  </Label>
                  <Input
                    id="setup-email"
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="admin@example.com"
                    autoComplete="email"
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <Label htmlFor="setup-password" hint="10+ characters">
                      Password
                    </Label>
                    <Input
                      id="setup-password"
                      type="password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      autoComplete="new-password"
                      minLength={10}
                      required
                    />
                  </div>
                  <div>
                    <Label htmlFor="setup-confirm">Confirm password</Label>
                    <Input
                      id="setup-confirm"
                      type="password"
                      value={confirm}
                      onChange={(event) => setConfirm(event.target.value)}
                      autoComplete="new-password"
                      minLength={10}
                      required
                    />
                  </div>
                </div>
                {error ? <ErrorBox message={error} /> : null}
                <div className="flex justify-end pt-1">
                  <Button type="submit">
                    Continue
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </Button>
                </div>
              </form>
            ) : null}

            {step === 1 ? (
              <form onSubmit={next} className="space-y-4">
                <div>
                  <p className="eyebrow text-primary">Step 2</p>
                  <h2 className="mt-1 text-lg font-bold tracking-tight">Name and serving</h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    This origin is used for file links, passkeys, and optional automatic HTTPS.
                  </p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <Label htmlFor="setup-site-name">Instance name</Label>
                    <Input
                      id="setup-site-name"
                      value={siteName}
                      onChange={(event) => setSiteName(event.target.value)}
                      required
                    />
                  </div>
                  <div>
                    <Label htmlFor="setup-site-url">Site URL</Label>
                    <Input
                      id="setup-site-url"
                      type="url"
                      value={caddyMode === 'managed' ? caddyDomain ? `https://${caddyDomain}` : '' : siteUrl}
                      onChange={(event) => setSiteUrl(event.target.value)}
                      placeholder="https://share.example.com"
                      disabled={caddyMode === 'managed'}
                      required
                    />
                  </div>
                </div>

                <div>
                  <Label>Serving mode</Label>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <ChoiceCard
                      selected={caddyMode === 'none'}
                      onClick={() => setCaddyMode('none')}
                      icon={Server}
                      title="Existing proxy"
                      description="Run Nimbus on port 3000. Use Caddy, nginx, or another proxy you manage."
                    />
                    <ChoiceCard
                      selected={caddyMode === 'managed'}
                      onClick={() => setCaddyMode('managed')}
                      icon={Zap}
                      title="Managed Caddy"
                      description={bootstrap?.container ? 'Unavailable in Docker. Use an external reverse proxy for containers.' : 'Nimbus downloads a verified Caddy binary and manages HTTPS for you.'}
                      badge="Self-contained"
                      disabled={bootstrap?.container}
                    />
                  </div>
                </div>

                {caddyMode === 'managed' ? (
                  <div className="space-y-3 rounded-xl border border-primary/20 bg-primary/[0.05] p-3.5">
                    <div className="flex items-start gap-2">
                      <Globe2 className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                      <p className="text-2xs leading-relaxed text-muted-foreground">
                        Point the domain's DNS at this server, open ports 80 and 443, and Caddy will
                        obtain a certificate automatically. The verified binary is stored in{' '}
                        <code className="font-mono text-foreground/80">data/caddy</code>.
                      </p>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <Label htmlFor="caddy-domain">Domain</Label>
                        <Input
                          id="caddy-domain"
                          value={caddyDomain}
                          onChange={(event) => setCaddyDomain(event.target.value.toLowerCase())}
                          placeholder="share.example.com"
                          required
                        />
                      </div>
                      <div>
                        <Label htmlFor="caddy-email" hint="ACME contact">
                          Email
                        </Label>
                        <Input
                          id="caddy-email"
                          type="email"
                          value={caddyEmail}
                          onChange={(event) => setCaddyEmail(event.target.value)}
                          placeholder="admin@example.com"
                        />
                      </div>
                    </div>
                  </div>
                ) : null}

                {error ? <ErrorBox message={error} /> : null}
                <div className="flex items-center justify-between">
                  <Button type="button" variant="ghost" onClick={() => setStep(0)}>
                    <ArrowLeft className="size-4" aria-hidden="true" />
                    Back
                  </Button>
                  <Button type="submit">
                    Review
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </Button>
                </div>
              </form>
            ) : null}

            {step === 2 ? (
              <div className="space-y-4">
                <div>
                  <p className="eyebrow text-primary">Step 3</p>
                  <h2 className="mt-1 text-lg font-bold tracking-tight">Ready to create</h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    No demo files, users, or seed content will be added.
                  </p>
                </div>
                <div className="divide-y divide-border/30 overflow-hidden rounded-xl border border-border/40">
                  <ReviewRow label="Owner" value={`${displayName || username} (${username})`} icon={UserRound} />
                  <ReviewRow label="Site name" value={siteName} icon={Sparkles} />
                  <ReviewRow
                    label="Origin"
                    value={caddyMode === 'managed' ? `https://${caddyDomain}` : siteUrl}
                    icon={Globe2}
                  />
                  <ReviewRow
                    label="Serving"
                    value={caddyMode === 'managed' ? 'Managed Caddy' : 'Existing proxy / port 3000'}
                    icon={caddyMode === 'managed' ? Zap : Server}
                  />
                  <ReviewRow
                    label="Security"
                    value="Password now · passkeys and 2FA after setup"
                    icon={KeyRound}
                  />
                </div>
                {error ? <ErrorBox message={error} /> : null}
                <div className="flex items-center justify-between">
                  <Button type="button" variant="ghost" onClick={() => setStep(1)} disabled={busy}>
                    <ArrowLeft className="size-4" aria-hidden="true" />
                    Back
                  </Button>
                  <Button type="button" onClick={finish} disabled={busy}>
                    {busy ? (
                      <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Check className="size-4" aria-hidden="true" />
                    )}
                    {busy ? 'Creating workspace…' : 'Create workspace'}
                  </Button>
                </div>
                {busy && caddyMode === 'managed' ? (
                  <p className="text-center text-2xs text-muted-foreground">
                    Managed Caddy may take a minute to download and validate.
                  </p>
                ) : null}
              </div>
            ) : null}

            {step === 3 && result ? (
              <div className="py-4 text-center">
                <div className="mx-auto grid size-12 place-items-center rounded-2xl border border-success/25 bg-success/15 text-success">
                  <Check className="size-6" aria-hidden="true" />
                </div>
                <h2 className="mt-4 text-lg font-bold tracking-tight">Workspace ready</h2>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
                  {result.user.username} is the owner. The next stop is the library — empty, and
                  ready for its first upload.
                </p>
                {result.caddy && result.caddy.ok === false ? (
                  <div className="mt-4 rounded-lg border border-warning/25 bg-warning/10 px-3 py-2.5 text-left">
                    <p className="text-xs font-medium text-warning">Caddy did not start</p>
                    <p className="mt-0.5 text-2xs leading-relaxed text-warning/80">
                      {result.caddy.error}. You can retry from Admin → Server after checking ports,
                      DNS, and the Caddy log.
                    </p>
                  </div>
                ) : result.caddy?.ok ? (
                  <div className="mt-4 rounded-lg border border-success/25 bg-success/10 px-3 py-2.5 text-2xs text-success">
                    Managed Caddy is running for {caddyDomain}.
                  </div>
                ) : null}
                <Button className="mt-5 w-full" onClick={() => onComplete(result.user)}>
                  Open Nimbus
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </main>

      <footer className="relative px-5 py-4 text-center text-[10px] text-muted-foreground">
        Self-hosted · No telemetry · Your data stays on this machine
      </footer>
    </div>
  );
}

function SetupFeature({
  icon: Icon,
  title,
  text,
}: {
  icon: typeof UserRound;
  title: string;
  text: string;
}) {
  return (
    <div className="flex items-start gap-3 rounded-xl border border-border/40 bg-card/40 p-3">
      <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
        <Icon className="size-4" aria-hidden="true" />
      </div>
      <div>
        <p className="text-xs font-medium">{title}</p>
        <p className="mt-0.5 text-2xs text-muted-foreground">{text}</p>
      </div>
    </div>
  );
}

function ChoiceCard({
  selected,
  onClick,
  icon: Icon,
  title,
  description,
  badge,
  disabled,
}: {
  selected: boolean;
  onClick: () => void;
  icon: typeof Server;
  title: string;
  description: string;
  badge?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={() => { if (!disabled) onClick(); }}
      disabled={disabled}
      className={cn(
        'relative rounded-xl border p-3 text-left transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none',
        disabled && 'cursor-not-allowed opacity-50',
        selected
          ? 'border-primary/40 bg-primary/[0.07]'
          : 'border-border/40 bg-input/20 hover:border-border/70 hover:bg-secondary/30',
      )}
    >
      <div className="flex items-center gap-2">
        <Icon className={cn('size-4', selected ? 'text-primary' : 'text-muted-foreground')} aria-hidden="true" />
        <span className="text-xs font-medium">{title}</span>
        {badge ? <Badge variant="outline">{badge}</Badge> : null}
      </div>
      <p className="mt-1.5 text-2xs leading-relaxed text-muted-foreground">{description}</p>
    </button>
  );
}

function ReviewRow({
  label,
  value,
  icon: Icon,
}: {
  label: string;
  value: string;
  icon: typeof UserRound;
}) {
  return (
    <div className="flex items-center gap-3 bg-input/15 px-3 py-2.5">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="w-24 shrink-0 text-2xs text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate text-right text-xs text-foreground/90">{value}</span>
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
