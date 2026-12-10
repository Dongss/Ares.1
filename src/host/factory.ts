// The clients of the code hosts the Master works with, made from its config: GitHub through the
// gh CLI, GitLab through the glab CLI, Gitea (and Forgejo) through its REST API with the token of
// the environment variable config.yaml's gitea section names.

import type { MasterConfig } from '../config/schema.js';
import { GiteaClient, GiteaError } from '../gitea/client.js';
import { GhCli } from '../github/client.js';
import { GlabCli } from '../gitlab/client.js';
import { t } from '../i18n.js';
import type { HostPlatform } from '../store/types.js';
import type { CodeHost } from './code-host.js';

/** The settings of the Master's config a code host's client is made with. */
export type CodeHostConfig = Pick<MasterConfig, 'bins' | 'github' | 'gitlab' | 'gitea'>;

/** The platforms a code host's client is made for. */
export type CodeHostPlatform = HostPlatform;

/**
 * Makes the code host's client for the config, once per platform and setting: while the settings
 * a platform's client is made with stay the same (its program, for GitLab the host, for Gitea its
 * address and the variable its token is read from, and the account), the same client comes back,
 * so what it keeps (gh's token, the members glab looked up, the permissions Gitea gave, the login
 * the caller asked it for) stays with it; a changed setting makes a new one. Each platform keeps
 * its own, so asking for one never replaces another's. Gitea's token itself is no setting: the
 * client reads it from the environment at every request.
 */
export class CodeHostFactory {
  private readonly cached = new Map<CodeHostPlatform, { key: string; host: CodeHost }>();

  get(config: CodeHostConfig, platform: CodeHostPlatform = 'github'): CodeHost {
    const made = making(config, platform);
    const cached = this.cached.get(platform);
    if (cached?.key === made.key) return cached.host;
    const host = made.make();
    this.cached.set(platform, { key: made.key, host });
    return host;
  }
}

/** What a platform's client is made with, as a key, and how to make it. */
interface Making {
  key: string;
  make: () => CodeHost;
}

function making(config: CodeHostConfig, platform: CodeHostPlatform): Making {
  switch (platform) {
    case 'github':
      return github(config);
    case 'gitlab':
      return gitlab(config);
    case 'gitea':
      return gitea(config);
  }
}

function github(config: CodeHostConfig): Making {
  const bin = config.bins.gh ?? 'gh';
  const account = config.github?.account;
  return { key: JSON.stringify([bin, account ?? '']), make: () => new GhCli(bin, account) };
}

function gitlab(config: CodeHostConfig): Making {
  const bin = config.bins.glab ?? 'glab';
  const host = config.gitlab?.host;
  const account = config.gitlab?.account;
  return {
    key: JSON.stringify([bin, host ?? '', account ?? '']),
    make: () => new GlabCli(bin, { host, account }),
  };
}

/**
 * Gitea has no default address to fall back on, as gh and glab do: without config.yaml's gitea
 * section there is no Gitea to reach.
 */
function gitea(config: CodeHostConfig): Making {
  const section = config.gitea;
  if (!section) {
    throw new GiteaError(
      t({
        zh: 'config.yaml 里没有 gitea 段：不知道连接哪个 Gitea，请先写上 gitea.url',
        en: 'config.yaml has no gitea section, so there is no Gitea to reach: set gitea.url first',
      }),
    );
  }
  const { url, token_env: tokenEnv, account } = section;
  return {
    key: JSON.stringify([url, tokenEnv, account ?? '']),
    make: () => new GiteaClient({ url, tokenEnv, account }),
  };
}
