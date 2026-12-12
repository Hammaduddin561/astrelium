import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as http from 'http';

export type AuthMethod = 'local' | 'offline' | 'google' | 'microsoft' | 'github';

export type AuthSessionView = {
  authenticated: boolean;
  user: { id: string; email: string; name: string; method: AuthMethod } | null;
  linked: {
    google: { connected: boolean; email?: string; name?: string };
    microsoft: { connected: boolean; email?: string; name?: string };
    github: { connected: boolean; email?: string; name?: string; login?: string };
  };
  oauth: {
    googleClientIdSet: boolean;
    microsoftClientIdSet: boolean;
    githubClientIdSet: boolean;
    redirectUri: string;
  };
};

type StoredUser = {
  id: string;
  email: string;
  name: string;
  passwordSalt?: string;
  passwordHash?: string;
  createdAt: number;
};

const LOOPBACK_PORT = 17866;
const REDIRECT_URI = `http://127.0.0.1:${LOOPBACK_PORT}/oauth/callback`;

function uid() {
  return crypto.randomUUID();
}

function hashPassword(password: string, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password: string, salt: string, hash: string) {
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  const a = Buffer.from(derived, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export class AuthService {
  private oauthServer: http.Server | null = null;
  private pendingOAuth: {
    provider: 'google' | 'microsoft' | 'github';
    verifier: string;
    state: string;
    clientId: string;
    clientSecret?: string;
  } | null = null;

  constructor(private readonly context: vscode.ExtensionContext) {}

  private usersKey = 'astrelium.auth.users';
  private sessionKey = 'astrelium.auth.session';
  private oauthKey = 'astrelium.auth.oauthClients';
  private linkedKey = 'astrelium.auth.linkedMeta';

  async getSession(): Promise<AuthSessionView> {
    const session = this.context.globalState.get<{
      userId: string;
      email: string;
      name: string;
      method: AuthMethod;
    } | null>(this.sessionKey, null);

    const oauth = this.context.globalState.get<{
      googleClientId?: string;
      microsoftClientId?: string;
      githubClientId?: string;
    }>(this.oauthKey, {});

    const linkedMeta = this.context.globalState.get<{
      google?: { email: string; name: string };
      microsoft?: { email: string; name: string };
      github?: { email: string; name: string; login?: string };
    }>(this.linkedKey, {});

    const googleTok = await this.context.secrets.get('astrelium.auth.google.accessToken');
    const msTok = await this.context.secrets.get('astrelium.auth.microsoft.accessToken');
    const ghTok = await this.context.secrets.get('astrelium.auth.github.accessToken');

    return {
      authenticated: Boolean(session),
      user: session
        ? {
            id: session.userId,
            email: session.email,
            name: session.name,
            method: session.method
          }
        : null,
      linked: {
        google: linkedMeta.google && googleTok
          ? { connected: true, email: linkedMeta.google.email, name: linkedMeta.google.name }
          : { connected: false },
        microsoft: linkedMeta.microsoft && msTok
          ? { connected: true, email: linkedMeta.microsoft.email, name: linkedMeta.microsoft.name }
          : { connected: false },
        github: linkedMeta.github && ghTok
          ? {
              connected: true,
              email: linkedMeta.github.email,
              name: linkedMeta.github.name,
              login: linkedMeta.github.login
            }
          : { connected: false }
      },
      oauth: {
        googleClientIdSet: Boolean(oauth.googleClientId),
        microsoftClientIdSet: Boolean(oauth.microsoftClientId),
        githubClientIdSet: Boolean(oauth.githubClientId),
        redirectUri: REDIRECT_URI
      }
    };
  }

  async setOAuthClients(patch: {
    googleClientId?: string;
    microsoftClientId?: string;
    githubClientId?: string;
    githubClientSecret?: string;
  }) {
    const current = this.context.globalState.get<Record<string, string>>(this.oauthKey, {});
    await this.context.globalState.update(this.oauthKey, {
      googleClientId: patch.googleClientId?.trim() || current.googleClientId || '',
      microsoftClientId: patch.microsoftClientId?.trim() || current.microsoftClientId || '',
      githubClientId: patch.githubClientId?.trim() || current.githubClientId || ''
    });
    if (typeof patch.githubClientSecret === 'string' && patch.githubClientSecret.trim()) {
      await this.context.secrets.store(
        'astrelium.auth.github.clientSecret',
        patch.githubClientSecret.trim()
      );
    }
    return this.getSession();
  }

  private getUsers(): StoredUser[] {
    return this.context.globalState.get<StoredUser[]>(this.usersKey, []);
  }

  private async saveUsers(users: StoredUser[]) {
    await this.context.globalState.update(this.usersKey, users);
  }

  private async setSession(user: StoredUser, method: AuthMethod) {
    await this.context.globalState.update(this.sessionKey, {
      userId: user.id,
      email: user.email,
      name: user.name,
      method
    });
  }

  async signupLocal(payload: { email: string; password: string; name?: string }) {
    const email = String(payload.email || '').trim().toLowerCase();
    const password = String(payload.password || '');
    if (!email.includes('@')) throw new Error('Valid email required');
    if (password.length < 8) throw new Error('Password must be at least 8 characters');

    const users = this.getUsers();
    if (users.some((u) => u.email === email)) {
      throw new Error('Account already exists — sign in instead');
    }
    const { salt, hash } = hashPassword(password);
    const user: StoredUser = {
      id: uid(),
      email,
      name: (payload.name || email.split('@')[0]).trim(),
      passwordSalt: salt,
      passwordHash: hash,
      createdAt: Date.now()
    };
    users.push(user);
    await this.saveUsers(users);
    await this.setSession(user, 'local');
    return this.getSession();
  }

  async loginLocal(payload: { email: string; password: string }) {
    const email = String(payload.email || '').trim().toLowerCase();
    const user = this.getUsers().find((u) => u.email === email);
    if (!user?.passwordHash || !user.passwordSalt) {
      throw new Error('No local account found for that email');
    }
    if (!verifyPassword(payload.password || '', user.passwordSalt, user.passwordHash)) {
      throw new Error('Incorrect password');
    }
    await this.setSession(user, 'local');
    return this.getSession();
  }

  async continueOffline(payload?: { name?: string }) {
    const email = 'local@astrelium.offline';
    const users = this.getUsers();
    let user = users.find((u) => u.email === email);
    if (!user) {
      user = {
        id: uid(),
        email,
        name: (payload?.name || 'Local operator').trim(),
        createdAt: Date.now()
      };
      users.push(user);
      await this.saveUsers(users);
    } else if (payload?.name) {
      user.name = payload.name.trim();
      await this.saveUsers(users);
    }
    await this.setSession(user, 'offline');
    return this.getSession();
  }

  async logout() {
    await this.context.globalState.update(this.sessionKey, null);
    return this.getSession();
  }

  async unlinkCloud(provider: 'google' | 'microsoft' | 'github') {
    const linked = this.context.globalState.get<Record<string, unknown>>(this.linkedKey, {});
    const next = { ...linked };
    delete next[provider];
    await this.context.globalState.update(this.linkedKey, next);
    if (provider === 'google') {
      await this.context.secrets.delete('astrelium.auth.google.accessToken');
      await this.context.secrets.delete('astrelium.auth.google.refreshToken');
    }
    if (provider === 'microsoft') {
      await this.context.secrets.delete('astrelium.auth.microsoft.accessToken');
      await this.context.secrets.delete('astrelium.auth.microsoft.refreshToken');
    }
    if (provider === 'github') {
      await this.context.secrets.delete('astrelium.auth.github.accessToken');
    }
    return this.getSession();
  }

  async getGitHubToken(): Promise<string | undefined> {
    const stored = await this.context.secrets.get('astrelium.auth.github.accessToken');
    if (stored) return stored;
    try {
      const ghSession = await vscode.authentication.getSession(
        'github',
        ['read:user', 'user:email', 'repo'],
        { createIfNone: false }
      );
      return ghSession?.accessToken;
    } catch {
      return undefined;
    }
  }

  /** Preferred IDE path: VS Code / Cursor built-in GitHub auth (no Client ID needed). */
  async signInWithGitHub(opts?: { forceNewSession?: boolean }) {
    const ghSession = await vscode.authentication.getSession(
      'github',
      ['read:user', 'user:email', 'repo'],
      opts?.forceNewSession ? { forceNewSession: true } : { createIfNone: true }
    );
    if (!ghSession?.accessToken) {
      throw new Error('GitHub sign-in cancelled');
    }

    const profileRes = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${ghSession.accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Astrelium'
      }
    });
    if (!profileRes.ok) {
      throw new Error(`GitHub profile failed: ${await profileRes.text()}`);
    }
    const profile = (await profileRes.json()) as {
      login?: string;
      name?: string;
      email?: string;
      id?: number;
    };

    let email = profile.email || '';
    if (!email) {
      const emailsRes = await fetch('https://api.github.com/user/emails', {
        headers: {
          Authorization: `Bearer ${ghSession.accessToken}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Astrelium'
        }
      });
      if (emailsRes.ok) {
        const emails = (await emailsRes.json()) as Array<{
          email: string;
          primary?: boolean;
          verified?: boolean;
        }>;
        const primary = emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified) || emails[0];
        email = primary?.email || '';
      }
    }
    if (!email) {
      email = `${profile.login || 'user'}@users.noreply.github.com`;
    }
    const name = profile.name || profile.login || ghSession.account.label || email;
    const login = profile.login || ghSession.account.label;

    await this.upsertOAuthUser(email, name, 'github');
    await this.context.secrets.store('astrelium.auth.github.accessToken', ghSession.accessToken);
    const linked = this.context.globalState.get<Record<string, unknown>>(this.linkedKey, {});
    await this.context.globalState.update(this.linkedKey, {
      ...linked,
      github: { email, name, login }
    });
    return this.getSession();
  }

  async startOAuth(provider: 'google' | 'microsoft' | 'github') {
    if (provider === 'github') {
      // IDE: use built-in GitHub provider (popup inside VS Code / Cursor)
      return this.signInWithGitHub().then(() => ({ ok: true, redirectUri: REDIRECT_URI }));
    }

    const oauth = this.context.globalState.get<{
      googleClientId?: string;
      microsoftClientId?: string;
    }>(this.oauthKey, {});
    const clientId = provider === 'google' ? oauth.googleClientId : oauth.microsoftClientId;
    if (!clientId) {
      throw new Error(
        provider === 'google'
          ? 'Set Google OAuth Client ID first (Astrelium: Set OAuth Clients)'
          : 'Set Microsoft OAuth Client ID first (Astrelium: Set OAuth Clients)'
      );
    }

    const { verifier, challenge } = pkce();
    const state = crypto.randomBytes(16).toString('hex');
    this.pendingOAuth = { provider, verifier, state, clientId };
    await this.ensureOAuthServer();

    let authUrl: string;
    if (provider === 'google') {
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        access_type: 'offline',
        prompt: 'consent'
      });
      authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
    } else {
      const params = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: REDIRECT_URI,
        response_mode: 'query',
        scope: 'openid profile email offline_access',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256'
      });
      authUrl = `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params}`;
    }

    await vscode.env.openExternal(vscode.Uri.parse(authUrl));
    return { ok: true, redirectUri: REDIRECT_URI };
  }

  private ensureOAuthServer() {
    if (this.oauthServer) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.oauthServer = http.createServer(async (req, res) => {
        try {
          const url = new URL(req.url || '/', `http://127.0.0.1:${LOOPBACK_PORT}`);
          if (url.pathname !== '/oauth/callback') {
            res.writeHead(404);
            res.end('Not found');
            return;
          }
          const code = url.searchParams.get('code');
          const state = url.searchParams.get('state');
          const err = url.searchParams.get('error');
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          if (err) {
            res.end(`<html><body style="font-family:sans-serif;background:#171a20;color:#edf0f5;padding:40px"><h2>Sign-in cancelled</h2><p>${err}</p></body></html>`);
            return;
          }
          res.end(`<html><body style="font-family:sans-serif;background:#171a20;color:#edf0f5;padding:40px"><h2>Signed in to Astrelium</h2><p>Return to VS Code.</p></body></html>`);
          if (code && state) await this.finishOAuth(code, state);
        } catch (error) {
          res.writeHead(500);
          res.end(String((error as Error).message || error));
        }
      });
      this.oauthServer.on('error', reject);
      this.oauthServer.listen(LOOPBACK_PORT, '127.0.0.1', () => resolve());
    });
  }

  private async finishOAuth(code: string, state: string) {
    const pending = this.pendingOAuth;
    this.pendingOAuth = null;
    if (!pending || pending.state !== state) throw new Error('OAuth state mismatch');

    if (pending.provider === 'google') {
      await this.exchangeGoogle(code, pending);
    } else {
      await this.exchangeMicrosoft(code, pending);
    }
  }

  private async exchangeGoogle(
    code: string,
    pending: { clientId: string; verifier: string }
  ) {
    const body = new URLSearchParams({
      client_id: pending.clientId,
      code,
      code_verifier: pending.verifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT_URI
    });
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    if (!tokenRes.ok) throw new Error(`Google token exchange failed: ${await tokenRes.text()}`);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token?: string;
    };
    const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    });
    const profile = profileRes.ok
      ? ((await profileRes.json()) as { email?: string; name?: string })
      : {};
    const email = profile.email || 'google-user';
    const name = profile.name || email;
    await this.upsertOAuthUser(email, name, 'google');
    await this.context.secrets.store('astrelium.auth.google.accessToken', tokens.access_token);
    if (tokens.refresh_token) {
      await this.context.secrets.store('astrelium.auth.google.refreshToken', tokens.refresh_token);
    }
    const linked = this.context.globalState.get<Record<string, unknown>>(this.linkedKey, {});
    await this.context.globalState.update(this.linkedKey, {
      ...linked,
      google: { email, name }
    });
  }

  private async exchangeMicrosoft(
    code: string,
    pending: { clientId: string; verifier: string }
  ) {
    const body = new URLSearchParams({
      client_id: pending.clientId,
      code,
      code_verifier: pending.verifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT_URI,
      scope: 'openid profile email offline_access'
    });
    const tokenRes = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    if (!tokenRes.ok) throw new Error(`Microsoft token exchange failed: ${await tokenRes.text()}`);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token?: string;
      id_token?: string;
    };

    let email = 'microsoft-user';
    let name = 'Microsoft user';
    try {
      const parts = String(tokens.id_token || '').split('.');
      if (parts.length >= 2) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
          preferred_username?: string;
          email?: string;
          name?: string;
        };
        email = payload.preferred_username || payload.email || email;
        name = payload.name || email;
      }
    } catch {
      // ignore
    }

    await this.upsertOAuthUser(email, name, 'microsoft');
    await this.context.secrets.store('astrelium.auth.microsoft.accessToken', tokens.access_token);
    if (tokens.refresh_token) {
      await this.context.secrets.store('astrelium.auth.microsoft.refreshToken', tokens.refresh_token);
    }
    const linked = this.context.globalState.get<Record<string, unknown>>(this.linkedKey, {});
    await this.context.globalState.update(this.linkedKey, {
      ...linked,
      microsoft: { email, name }
    });
  }

  private async upsertOAuthUser(email: string, name: string, method: AuthMethod) {
    const users = this.getUsers();
    let user = users.find((u) => u.email === email);
    if (!user) {
      user = { id: uid(), email, name, createdAt: Date.now() };
      users.push(user);
      await this.saveUsers(users);
    } else {
      user.name = name;
      await this.saveUsers(users);
    }
    await this.setSession(user, method);
  }

  dispose() {
    if (this.oauthServer) {
      this.oauthServer.close();
      this.oauthServer = null;
    }
  }
}
