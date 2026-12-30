import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, Lock } from 'lucide-react';
import { api } from '../lib/api';
import type { PublicUser } from '../../shared/types';

interface AuthScreenProps {
  setupRequired: boolean;
  onAuthenticated: (
    user: PublicUser,
    partner: Pick<PublicUser, 'id' | 'displayName' | 'username'> | null
  ) => void;
}

const BACKDROP_URL = '/src/assets/images/cinema_login_backdrop_1798642627977.jpg';

export function AuthScreen({ setupRequired, onAuthenticated }: AuthScreenProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [u1Name, setU1Name] = useState('');
  const [u1User, setU1User] = useState('');
  const [u1Pass, setU1Pass] = useState('');
  const [u2Name, setU2Name] = useState('');
  const [u2User, setU2User] = useState('');
  const [u2Pass, setU2Pass] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!username.trim() || !password) {
      setError('Enter both your username and password.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.login(username.trim(), password);
      onAuthenticated(res.user, res.partner);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSetup(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!u1Name.trim() || !u1User.trim() || u1Pass.length < 6) {
      setError('Complete Viewer 1 details with a password of at least 6 characters.');
      return;
    }
    if (!u2Name.trim() || !u2User.trim() || u2Pass.length < 6) {
      setError('Complete Viewer 2 details with a password of at least 6 characters.');
      return;
    }
    if (u1User.trim().toLowerCase() === u2User.trim().toLowerCase()) {
      setError('Both accounts must have different usernames.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.setupAccounts({
        user1: { displayName: u1Name.trim(), username: u1User.trim(), password: u1Pass },
        user2: { displayName: u2Name.trim(), username: u2User.trim(), password: u2Pass },
      });
      onAuthenticated(res.user, res.partner);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not complete setup.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="relative flex min-h-screen flex-col justify-center overflow-hidden bg-[#0B0B0D] px-4 py-10 sm:px-6 lg:px-8">
      <div className="pointer-events-none fixed inset-0">
        <img
          src={BACKDROP_URL}
          alt=""
          aria-hidden="true"
          referrerPolicy="no-referrer"
          className="h-full w-full object-cover opacity-55"
          onError={(e) => {
            (e.currentTarget as HTMLImageElement).style.display = 'none';
          }}
        />
        <div className="absolute inset-0 bg-gradient-to-t from-[#0B0B0D] via-[#0B0B0D]/60 to-[#0B0B0D]/45" />
        <div className="absolute inset-0 bg-gradient-to-r from-[#0B0B0D]/75 via-[#0B0B0D]/45 to-[#0B0B0D]/75" />
      </div>

      <main className={`relative z-10 mx-auto w-full ${setupRequired ? 'max-w-2xl' : 'max-w-md'}`}>
        <div className="mb-8 text-center">
          <h1 className="font-display text-4xl font-medium tracking-tight text-[#F4F1EC] sm:text-5xl">
            Everframe
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-[#9E9990]">
            {setupRequired
              ? 'Save two seats for your quiet little corner.'
              : 'A quiet little corner for movie nights, made just for two.'}
          </p>
        </div>

        <div className="rounded-xl border border-[#26262D] bg-[#141418]/92 p-5 shadow-2xl backdrop-blur-sm sm:p-8">
          {setupRequired ? (
            <form onSubmit={handleSetup} className="space-y-6" noValidate>
              <div className="grid gap-6 sm:grid-cols-2">
                <fieldset className="space-y-3">
                  <legend className="text-sm font-medium text-[#F4F1EC]">First viewer</legend>
                  <div>
                    <label htmlFor="u1-name" className="mb-1 block text-xs text-[#9E9990]">
                      Display name
                    </label>
                    <input
                      id="u1-name"
                      type="text"
                      value={u1Name}
                      onChange={(e) => setU1Name(e.target.value)}
                      placeholder="Fiad"
                      autoComplete="name"
                      className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F1EC] placeholder:text-[#9E9990]/50 focus:border-[#C9A26B] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="u1-user" className="mb-1 block text-xs text-[#9E9990]">
                      Username or email
                    </label>
                    <input
                      id="u1-user"
                      type="text"
                      value={u1User}
                      onChange={(e) => setU1User(e.target.value)}
                      placeholder="fiad"
                      autoComplete="username"
                      className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F1EC] placeholder:text-[#9E9990]/50 focus:border-[#C9A26B] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="u1-pass" className="mb-1 block text-xs text-[#9E9990]">
                      Password
                    </label>
                    <input
                      id="u1-pass"
                      type="password"
                      value={u1Pass}
                      onChange={(e) => setU1Pass(e.target.value)}
                      placeholder="At least 6 characters"
                      autoComplete="new-password"
                      className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F1EC] placeholder:text-[#9E9990]/50 focus:border-[#C9A26B] focus:outline-none"
                    />
                  </div>
                </fieldset>

                <fieldset className="space-y-3">
                  <legend className="text-sm font-medium text-[#F4F1EC]">Second viewer</legend>
                  <div>
                    <label htmlFor="u2-name" className="mb-1 block text-xs text-[#9E9990]">
                      Display name
                    </label>
                    <input
                      id="u2-name"
                      type="text"
                      value={u2Name}
                      onChange={(e) => setU2Name(e.target.value)}
                      placeholder="Habi"
                      className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F1EC] placeholder:text-[#9E9990]/50 focus:border-[#C9A26B] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="u2-user" className="mb-1 block text-xs text-[#9E9990]">
                      Username or email
                    </label>
                    <input
                      id="u2-user"
                      type="text"
                      value={u2User}
                      onChange={(e) => setU2User(e.target.value)}
                      placeholder="habi"
                      className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F1EC] placeholder:text-[#9E9990]/50 focus:border-[#C9A26B] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="u2-pass" className="mb-1 block text-xs text-[#9E9990]">
                      Password
                    </label>
                    <input
                      id="u2-pass"
                      type="password"
                      value={u2Pass}
                      onChange={(e) => setU2Pass(e.target.value)}
                      placeholder="At least 6 characters"
                      autoComplete="new-password"
                      className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F1EC] placeholder:text-[#9E9990]/50 focus:border-[#C9A26B] focus:outline-none"
                    />
                  </div>
                </fieldset>
              </div>

              {error && (
                <p role="alert" className="rounded-lg border border-[#B43C3C]/50 bg-[#B43C3C]/10 px-3.5 py-2.5 text-sm text-[#F2B8B8]">
                  {error}
                </p>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="w-full rounded-lg bg-[#C9A26B] px-4 py-3 text-sm font-medium text-[#0B0B0D] transition-colors hover:bg-[#D8B580] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] disabled:opacity-60"
              >
                {submitting ? 'Setting up your corner...' : 'Save our two seats'}
              </button>

              <p className="flex items-center justify-center gap-1.5 text-center text-xs text-[#9E9990]">
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Setup locks once both seats are claimed.</span>
              </p>
            </form>
          ) : (
            <form onSubmit={handleLogin} className="space-y-4" noValidate>
              <div>
                <label htmlFor="login-username" className="mb-1.5 block text-sm text-[#9E9990]">
                  Username or email
                </label>
                <input
                  id="login-username"
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  autoFocus
                  placeholder="Enter your username"
                  className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F1EC] placeholder:text-[#9E9990]/50 focus:border-[#C9A26B] focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="login-password" className="mb-1.5 block text-sm text-[#9E9990]">
                  Password
                </label>
                <div className="relative">
                  <input
                    id="login-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                    placeholder="Enter your password"
                    className="w-full rounded-lg border border-[#26262D] bg-[#0B0B0D] px-3.5 py-2.5 pr-10 text-sm text-[#F4F1EC] placeholder:text-[#9E9990]/50 focus:border-[#C9A26B] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-[#9E9990] transition-colors hover:text-[#F4F1EC]"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              {error && (
                <p role="alert" className="rounded-lg border border-[#B43C3C]/50 bg-[#B43C3C]/10 px-3.5 py-2.5 text-sm text-[#F2B8B8]">
                  {error}
                </p>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="mt-2 w-full rounded-lg bg-[#C9A26B] px-4 py-3 text-sm font-medium text-[#0B0B0D] transition-colors hover:bg-[#D8B580] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C9A26B] disabled:opacity-60"
              >
                {submitting ? 'Opening the door...' : 'Come on in'}
              </button>

              <p className="pt-2 text-center text-xs text-[#9E9990]">
                Only the two of you have keys to Everframe.
              </p>
            </form>
          )}
        </div>
      </main>
    </div>
  );
}
